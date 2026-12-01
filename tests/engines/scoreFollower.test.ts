import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MusicXmlImporter } from '@engines/score/musicXmlImporter';
import { renderScoreWithVerovio } from '@engines/score/verovioEngine';
import {
  applyActiveHighlightsToSvg,
  buildScoreLayoutIndex,
  evaluateScoreStateAt,
} from '@engines/score/scoreFollower';

const FIXTURES_DIR = resolve(process.cwd(), 'tests/fixtures/musicxml');

describe('Score follower & bounding-box index (SCO-05)', () => {
  it('extracts multi-system and note bounding boxes from Verovio SVG', async () => {
    const bytes = new Uint8Array(await readFile(resolve(FIXTURES_DIR, '01_grand_staff_chords.musicxml')));
    const importer = new MusicXmlImporter();
    const res = await importer.importFromBytes(bytes, '01_grand_staff_chords.musicxml');
    const vrv = await renderScoreWithVerovio(res.scoreAsset.rawXml!, { preferEncodedBreaks: true });
    const index = buildScoreLayoutIndex(vrv);

    expect(index.systems.length).toBe(2);
    expect(index.systems[0]!.box.width).toBeGreaterThan(0.5);
    expect(index.notesById.size).toBeGreaterThan(10);

    const stateStart = evaluateScoreStateAt(index, res.timelineIR, 0, true);
    expect(stateStart.currentSystemIndex).toBe(0);
    expect(stateStart.activeNoteBoxes.length).toBeGreaterThan(0);

    // Measure 3 starts at 4.0s (4_000_000 us at 120 BPM) -> System 1
    const stateSys2 = evaluateScoreStateAt(index, res.timelineIR, 4_200_000, true);
    expect(stateSys2.currentSystemIndex).toBe(1);
    expect(stateSys2.scrollOffsetNormY).toBeGreaterThan(0);
  });

  it('tracks repeats deterministically across 1st and 2nd passes', async () => {
    const bytes = new Uint8Array(await readFile(resolve(FIXTURES_DIR, '03_repeats_volta.musicxml')));
    const importer = new MusicXmlImporter();
    const res = await importer.importFromBytes(bytes, '03_repeats_volta.musicxml');
    const vrv = await renderScoreWithVerovio(res.scoreAsset.rawXml!);
    const index = buildScoreLayoutIndex(vrv);

    // Pass 1 measure 1 (~200ms) vs Pass 2 measure 1 (~4200ms after 2 measures @ 120BPM = 4s)
    const pass1 = evaluateScoreStateAt(index, res.timelineIR, 200_000, false);
    const pass2 = evaluateScoreStateAt(index, res.timelineIR, 4_200_000, false);

    expect(pass1.activeNotatedNoteIds.length).toBeGreaterThan(0);
    expect(pass2.activeNotatedNoteIds.length).toBeGreaterThan(0);
    // Both passes revisit measure 1's engraved note IDs
    expect(pass2.activeNotatedNoteIds).toEqual(pass1.activeNotatedNoteIds);

    const highlightedSvg = applyActiveHighlightsToSvg(vrv.svgs[0]!, pass1.activeNotatedNoteIds);
    expect(highlightedSvg).toContain('fermata-active-note');
  });

  it('anchors cursor to latest onset rather than an older held bass note', async () => {
    const bytes = new Uint8Array(await readFile(resolve(FIXTURES_DIR, '01_grand_staff_chords.musicxml')));
    const importer = new MusicXmlImporter();
    const res = await importer.importFromBytes(bytes, '01_grand_staff_chords.musicxml');
    const vrv = await renderScoreWithVerovio(res.scoreAsset.rawXml!, { preferEncodedBreaks: true });
    const index = buildScoreLayoutIndex(vrv);

    // In measure 1, voice 2 holds G4 for 2000ms while voice 1 moves at 1000ms to D5.
    // At 1200ms, activeNotatedNoteIds includes G4, but cursor MUST be past beat 1 (>= D5 x position).
    const beat1 = evaluateScoreStateAt(index, res.timelineIR, 100_000, true);
    const beat3 = evaluateScoreStateAt(index, res.timelineIR, 1_200_000, true);
    expect(beat3.cursorNormalizedX).toBeGreaterThan(beat1.cursorNormalizedX);
    expect(beat3.activeNotatedNoteIds.length).toBeGreaterThanOrEqual(2);
  });
});
