import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MusicXmlImporter } from '@engines/score/musicXmlImporter';
import { renderScoreWithVerovio } from '@engines/score/verovioEngine';
import {
  applyActiveHighlightsToSvg,
  buildScoreDisplayPageSvg,
  buildScoreLayoutIndex,
  buildSingleSystemSvg,
  computeSystemBitmapSize,
  evaluateScoreStateAt,
  getScoreDisplayPages,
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

  it('slices an 8-system single-page score into single systems, prevents multi-voice cursor bounce, and uses cut or fade on line change', async () => {
    // 16 measures, 2 measures per encoded system => 8 systems on 1 Verovio page
    // Includes 2nd-interval displaced chords, conflicting voices, and grace notes
    let measures = '';
    for (let m = 1; m <= 16; m++) {
      const brk = m > 1 && (m - 1) % 2 === 0 ? '<print new-system="yes"/>' : '';
      const attrs =
        m === 1
          ? '<attributes><divisions>4</divisions><key><fifths>0</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><staves>2</staves><clef number="1"><sign>G</sign><line>2</line></clef><clef number="2"><sign>F</sign><line>4</line></clef></attributes>'
          : '';
      measures += `<measure number="${m}">${brk}${attrs}
        <note><pitch><step>C</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>quarter</type><staff>1</staff></note>
        <note><chord/><pitch><step>D</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>quarter</type><staff>1</staff></note>
        <note><grace/><pitch><step>E</step><octave>5</octave></pitch><voice>1</voice><type>16th</type><staff>1</staff></note>
        <note><pitch><step>F</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>quarter</type><staff>1</staff></note>
        <note><pitch><step>G</step><octave>5</octave></pitch><duration>8</duration><voice>1</voice><type>half</type><staff>1</staff></note>
        <backup><duration>16</duration></backup>
        <note><pitch><step>B</step><octave>4</octave></pitch><duration>2</duration><voice>2</voice><type>eighth</type><staff>1</staff></note>
        <note><pitch><step>A</step><octave>4</octave></pitch><duration>2</duration><voice>2</voice><type>eighth</type><staff>1</staff></note>
        <note><pitch><step>C</step><octave>5</octave></pitch><duration>4</duration><voice>2</voice><type>quarter</type><staff>1</staff></note>
        <note><pitch><step>D</step><octave>5</octave></pitch><duration>8</duration><voice>2</voice><type>half</type><staff>1</staff></note>
        <backup><duration>16</duration></backup>
        <note><pitch><step>C</step><octave>3</octave></pitch><duration>16</duration><voice>3</voice><type>whole</type><staff>2</staff></note>
      </measure>`;
    }
    const xml = `<?xml version="1.0" encoding="UTF-8"?><score-partwise version="3.1"><part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list><part id="P1">${measures}</part></score-partwise>`;

    const importer = new MusicXmlImporter();
    const res = await importer.importFromBytes(new TextEncoder().encode(xml), 'eight_systems.musicxml', {
      preferEncodedBreaks: true,
    });
    const vrv = await renderScoreWithVerovio(res.scoreAsset.rawXml!, { preferEncodedBreaks: true });
    const index = buildScoreLayoutIndex(vrv);

    expect(index.systems.length).toBe(8);
    const sys1 = index.systems[1]!;
    const fullPageSvg = vrv.svgs[sys1.pageIndex]!;
    const croppedSvg = buildSingleSystemSvg(fullPageSvg, sys1);
    expect(croppedSvg.length).toBeLessThan(fullPageSvg.length * 0.45);
    expect(croppedSvg).toContain(sys1.id);
    expect(croppedSvg).not.toContain(index.systems[0]!.id);

    const bmpSize = computeSystemBitmapSize(sys1.svgCrop, 2048);
    expect(bmpSize.width).toBe(2048);
    expect(bmpSize.height).toBeLessThan(600);

    // Sample every 10ms across the entire piece: within each system, cursor X must NEVER decrease
    let prevSys = -1;
    let prevX = 0;
    const transitionTimesUs: number[] = [];
    for (let tUs = 0; tUs <= res.timelineIR.durationMicros; tUs += 10_000) {
      const st = evaluateScoreStateAt(index, res.timelineIR, tUs, false);
      expect(st.systemFadeAlpha).toBe(1);
      if (st.currentSystemIndex === prevSys) {
        expect(st.cursorNormalizedX).toBeGreaterThanOrEqual(prevX - 1e-9);
      } else if (prevSys !== -1) {
        transitionTimesUs.push(tUs);
      }
      prevSys = st.currentSystemIndex;
      prevX = st.cursorNormalizedX;
    }

    expect(transitionTimesUs.length).toBe(7);

    // When fadeOnSystemChange=true, transition starts faded down and reaches 1.0 after >= 180ms
    const transUs = transitionTimesUs[0]!;
    const fadeStart = evaluateScoreStateAt(index, res.timelineIR, transUs, true);
    const fadeEnd = evaluateScoreStateAt(index, res.timelineIR, transUs + 220_000, true);
    expect(fadeStart.systemFadeAlpha).toBeLessThan(0.5);
    expect(fadeEnd.systemFadeAlpha).toBe(1);
  });

  it('invalidates cursor run cache across landscape/portrait relayouts sharing the same timemap', async () => {
    const demoSource = await readFile(resolve(process.cwd(), 'src/renderer/demo/demoScore.ts'), 'utf8');
    const demoXml = demoSource.match(/export const DEMO_PIANO_MUSICXML = `([\s\S]*?)`;/)![1]!;
    const importer = new MusicXmlImporter();
    const res = await importer.importFromBytes(new TextEncoder().encode(demoXml), 'demo.musicxml', {
      includeVerovioTimemap: true,
      preferEncodedBreaks: false,
    });

    const landscapeVrv = await renderScoreWithVerovio(demoXml, {
      preferEncodedBreaks: false,
      pageWidth: 1850,
      scale: 48,
    });
    const portraitVrv = await renderScoreWithVerovio(demoXml, {
      preferEncodedBreaks: false,
      pageWidth: 1200,
      scale: 48,
    });

    const landscapeIdx = buildScoreLayoutIndex(landscapeVrv);
    const portraitIdx = buildScoreLayoutIndex(portraitVrv);
    expect(portraitIdx.systems.length).toBeGreaterThan(landscapeIdx.systems.length);

    // Evaluate landscape first with res.timelineIR (which populates the cache for that timemap object),
    // then evaluate portrait with the exact same timeline object: portrait MUST use its own system layout!
    const probeUs = 4_286_000;
    const landscapeState = evaluateScoreStateAt(landscapeIdx, res.timelineIR, probeUs, false);
    const portraitState = evaluateScoreStateAt(portraitIdx, res.timelineIR, probeUs, false);
    const freshPortraitIdx = buildScoreLayoutIndex(portraitVrv);
    const expectedPortraitState = evaluateScoreStateAt(freshPortraitIdx, res.timelineIR, probeUs, false);

    expect(landscapeState.currentSystemIndex).toBe(0);
    expect(portraitState.currentSystemIndex).toBe(expectedPortraitState.currentSystemIndex);
    expect(portraitState.currentSystemIndex).toBeGreaterThan(landscapeState.currentSystemIndex);
  });

  it('filters cross-system tie bounding-box outliers and clamps scanline V-bounds around staves', async () => {
    const demoSource = await readFile(resolve(process.cwd(), 'src/renderer/demo/demoScore.ts'), 'utf8');
    const demoXml = demoSource.match(/export const DEMO_PIANO_MUSICXML = `([\s\S]*?)`;/)![1]!;
    const importer = new MusicXmlImporter();
    const res = await importer.importFromBytes(new TextEncoder().encode(demoXml), 'demo.musicxml', {
      includeVerovioTimemap: true,
      preferEncodedBreaks: true,
    });
    const vrv = await renderScoreWithVerovio(demoXml, {
      preferEncodedBreaks: true,
      pageWidth: 1850,
      scale: 48,
    });
    const index = buildScoreLayoutIndex(vrv);

    expect(index.systems.length).toBe(2);
    const sys0 = index.systems[0]!;
    const sys1 = index.systems[1]!;

    // Cross-system tie box (~y=4164, total height ~4870 unfiltered) must NOT inflate system 0 crop height
    expect(sys0.svgCrop.height).toBeLessThan(4300);
    expect(Math.abs(sys0.svgCrop.height - sys1.svgCrop.height)).toBeLessThan(300);

    // Cursor vertical bounds must hug the staff lines symmetrically without extending far above/below
    expect(sys0.cursorVMin).toBeGreaterThan(0.05);
    expect(sys0.cursorVMax).toBeLessThan(0.9);
    expect(sys0.cursorVMax - sys0.cursorVMin).toBeLessThan(0.85);

    const state = evaluateScoreStateAt(index, res.timelineIR, 0, false);
    expect(state.cursorVMin).toBe(sys0.cursorVMin);
    expect(state.cursorVMax).toBe(sys0.cursorVMax);
  });

  it('glides cursor continuously to the right barline at system end and piece end', async () => {
    const demoSource = await readFile(resolve(process.cwd(), 'src/renderer/demo/demoScore.ts'), 'utf8');
    const demoXml = demoSource.match(/export const DEMO_PIANO_MUSICXML = `([\s\S]*?)`;/)![1]!;
    const importer = new MusicXmlImporter();
    const res = await importer.importFromBytes(new TextEncoder().encode(demoXml), 'demo.musicxml', {
      includeVerovioTimemap: true,
      preferEncodedBreaks: true,
    });
    const vrv = await renderScoreWithVerovio(demoXml, {
      preferEncodedBreaks: true,
      pageWidth: 1850,
      scale: 48,
    });
    const index = buildScoreLayoutIndex(vrv);

    // Measure 4 Beat 3 (last onset on System 0) is at t=6.0s; System 1 begins at t=8.0s (120 BPM)
    const sys0LastOnset = evaluateScoreStateAt(index, res.timelineIR, 6_000_000, false);
    const sys0LateHold = evaluateScoreStateAt(index, res.timelineIR, 7_500_000, false);
    expect(sys0LastOnset.currentSystemIndex).toBe(0);
    expect(sys0LateHold.currentSystemIndex).toBe(0);
    expect(sys0LateHold.cursorNormalizedX).toBeGreaterThan(sys0LastOnset.cursorNormalizedX + 0.04);
    expect(sys0LateHold.cursorNormalizedX).toBeLessThanOrEqual(index.systems[0]!.staffEndNormX + 1e-6);

    // During negative lead-in time before t=0, no notes are highlighted and cursor stays parked on System 0 start
    const preRoll = evaluateScoreStateAt(index, res.timelineIR, -1_000_000, true);
    expect(preRoll.currentSystemIndex).toBe(0);
    expect(preRoll.activeNotatedNoteIds.length).toBe(0);
    expect(preRoll.activeNoteBoxes.length).toBe(0);

    // Measure 8 (final whole-note chord) onsets around ~14.0s and sustains to end (~16.0s+)
    const finalOnset = evaluateScoreStateAt(index, res.timelineIR, 14_000_000, false);
    const finalEnd = evaluateScoreStateAt(index, res.timelineIR, res.timelineIR.durationMicros, false);
    expect(finalOnset.currentSystemIndex).toBe(1);
    expect(finalEnd.currentSystemIndex).toBe(1);
    expect(finalEnd.cursorNormalizedX).toBeCloseTo(index.systems[1]!.staffEndNormX, 4);
    expect(finalEnd.cursorNormalizedX).toBeGreaterThan(finalOnset.cursorNormalizedX + 0.08);
  });

  it('keeps uniform crop width and height when a Verovio score ends with a narrow final system', async () => {
    let measures = '';
    for (let m = 1; m <= 5; m++) {
      const brk = m === 5 ? '<print new-system="yes"/>' : '';
      const attrs = m === 1
        ? '<attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time><staves>2</staves><clef number="1"><sign>G</sign><line>2</line></clef><clef number="2"><sign>F</sign><line>4</line></clef></attributes>'
        : '';
      measures += `<measure number="${m}">${brk}${attrs}
        <note><pitch><step>C</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>whole</type><staff>1</staff></note>
        <backup><duration>4</duration></backup>
        <note><pitch><step>C</step><octave>3</octave></pitch><duration>4</duration><voice>2</voice><type>whole</type><staff>2</staff></note>
      </measure>`;
    }
    const xml = `<?xml version="1.0" encoding="UTF-8"?><score-partwise version="3.1"><part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list><part id="P1">${measures}</part></score-partwise>`;
    const vrv = await renderScoreWithVerovio(xml, { preferEncodedBreaks: true, pageWidth: 1850, scale: 48 });
    const index = buildScoreLayoutIndex(vrv);

    expect(index.systems).toHaveLength(2);
    expect(index.systems[0]!.svgCrop.width).toBeCloseTo(index.systems[1]!.svgCrop.width, 4);
    expect(index.systems[0]!.svgCrop.height).toBeCloseTo(index.systems[1]!.svgCrop.height, 4);
  });

  it('stacks multiple systems per display page with uniform scale, page-only fade, and mapped cursor/highlight boxes', async () => {
    let measures = '';
    for (let m = 1; m <= 8; m++) {
      const brk = m > 1 ? '<print new-system="yes"/>' : '';
      const attrs = m === 1
        ? '<attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time><staves>2</staves><clef number="1"><sign>G</sign><line>2</line></clef><clef number="2"><sign>F</sign><line>4</line></clef></attributes>'
        : '';
      measures += `<measure number="${m}">${brk}${attrs}
        <note><pitch><step>C</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>whole</type><staff>1</staff></note>
        <backup><duration>4</duration></backup>
        <note><pitch><step>C</step><octave>3</octave></pitch><duration>4</duration><voice>2</voice><type>whole</type><staff>2</staff></note>
      </measure>`;
    }
    const xml = `<?xml version="1.0" encoding="UTF-8"?><score-partwise version="3.1"><part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list><part id="P1">${measures}</part></score-partwise>`;
    const importer = new MusicXmlImporter();
    const res = await importer.importFromBytes(new TextEncoder().encode(xml), 'eight_lines.musicxml', {
      includeVerovioTimemap: true,
      preferEncodedBreaks: true,
    });
    const vrv = await renderScoreWithVerovio(res.scoreAsset.rawXml!, {
      preferEncodedBreaks: true,
      pageWidth: 1850,
      scale: 48,
    });
    const index = buildScoreLayoutIndex(vrv);
    expect(index.systems).toHaveLength(8);

    // 8 systems at 3 per page -> 3 display pages: [0,1,2], [3,4,5], [6,7]
    const pages = getScoreDisplayPages(index, 3);
    expect(pages).toHaveLength(3);
    expect(pages[0]!.slots).toHaveLength(3);
    expect(pages[2]!.slots).toHaveLength(2);
    // Final partial page keeps identical crop width & height so staff size never jumps
    expect(pages[2]!.svgCrop.width).toBeCloseTo(pages[0]!.svgCrop.width, 4);
    expect(pages[2]!.svgCrop.height).toBeCloseTo(pages[0]!.svgCrop.height, 4);

    // Tall multi-line page bitmap preserves exact aspect ratio
    const tallCrop = { x: 0, y: 0, width: 1000, height: 1800, innerW: 1000, innerH: 1800 };
    const tallBmp = computeSystemBitmapSize(tallCrop, 2560);
    expect(tallBmp.height).toBeLessThanOrEqual(4096);
    expect(Math.abs(tallBmp.height / tallBmp.width - 1.8)).toBeLessThan(0.01);

    // Composed page SVG embeds all 3 systems with scoped IDs
    const page0Svg = buildScoreDisplayPageSvg(vrv.svgs, index, 0, 3);
    expect(page0Svg).toContain(`s0_${index.systems[0]!.id}`);
    expect(page0Svg).toContain(`s1_${index.systems[1]!.id}`);
    expect(page0Svg).toContain(`s2_${index.systems[2]!.id}`);

    // Each measure is 2s @ 120 BPM: sys 0=[0..2s], sys 1=[2..4s], sys 2=[4..6s], sys 3=[6..8s] (page 1)
    const onLine0 = evaluateScoreStateAt(index, res.timelineIR, 200_000, true, 3);
    const onLine1Start = evaluateScoreStateAt(index, res.timelineIR, 2_010_000, true, 3);
    const onLine2 = evaluateScoreStateAt(index, res.timelineIR, 4_200_000, true, 3);
    const onPage1Start = evaluateScoreStateAt(index, res.timelineIR, 6_010_000, true, 3);
    const onPage1AfterFade = evaluateScoreStateAt(index, res.timelineIR, 6_250_000, true, 3);

    expect(onLine0.displayPageIndex).toBe(0);
    expect(onLine1Start.displayPageIndex).toBe(0);
    expect(onLine2.displayPageIndex).toBe(0);
    expect(onPage1Start.displayPageIndex).toBe(1);

    // Moving from line 0 -> line 1 on the SAME page must NOT fade the page
    expect(onLine1Start.systemFadeAlpha).toBe(1);
    // Turning from page 0 -> page 1 MUST fade smoothly
    expect(onPage1Start.systemFadeAlpha).toBeLessThan(0.5);
    expect(onPage1AfterFade.systemFadeAlpha).toBe(1);

    // Vertical cursor bounds & active note boxes progress cleanly from top slot -> middle -> bottom
    expect(onLine0.cursorVMax).toBeLessThan(0.35);
    expect(onLine1Start.cursorVMin).toBeGreaterThan(0.33);
    expect(onLine1Start.cursorVMax).toBeLessThan(0.68);
    expect(onLine2.cursorVMin).toBeGreaterThan(0.66);
    expect(onLine0.activeNoteBoxes.length).toBeGreaterThan(0);
    expect(onLine2.activeNoteBoxes.length).toBeGreaterThan(0);
    expect(onLine2.activeNoteBoxes[0]!.y).toBeGreaterThan(onLine0.activeNoteBoxes[0]!.y + 0.5);
  });
});
