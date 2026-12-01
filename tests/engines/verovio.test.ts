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

    // Exact tie chain links (C5 -> C5, C3 -> C3, never mismatched across voices/staves)
    const noteById = new Map(result.timelineIR.scoreNotes.map((n) => [n.id, n]));
    const c5Stop = noteById.get(tiedC5!.scoreNoteIds[1]!);
    const c3Stop = noteById.get(tiedC3!.scoreNoteIds[1]!);
    expect(c5Stop?.tiedFromId).toBe(tiedC5!.scoreNoteIds[0]);
    expect(c3Stop?.tiedFromId).toBe(tiedC3!.scoreNoteIds[0]);
    expect(noteById.get(tiedC5!.scoreNoteIds[0]!)?.tiedToId).toBe(tiedC5!.scoreNoteIds[1]);
  });

  it('expands repeats and 1st/2nd volta endings and aligns Verovio timemap', async () => {
    const bytes = await loadFixture('03_repeats_volta.musicxml');
    const result = await importer.importFromBytes(bytes, '03_repeats_volta.musicxml');

    // Measure 1 (C5, D5) played twice -> occurrence 0 and occurrence 1
    const c5Occurrences = result.timelineIR.performanceNotes.filter((n) => n.midiPitch === 72);
    expect(c5Occurrences.length).toBe(2);
    expect(c5Occurrences.map((n) => n.repeatOccurrence)).toEqual([0, 1]);

    // Every performance note's scoreNoteIds exists in scoreNotes (zero dangling repeat references)
    const writtenIds = new Set(result.timelineIR.scoreNotes.map((s) => s.id));
    for (const perf of result.timelineIR.performanceNotes) {
      expect(perf.scoreNoteIds.length).toBeGreaterThan(0);
      for (const sid of perf.scoreNoteIds) {
        expect(writtenIds.has(sid)).toBe(true);
      }
    }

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

  it('integrates mid-measure tempo changes piecewise and shares tempo map across all parts', async () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="4.0">
  <part-list>
    <score-part id="P1"><part-name>RH</part-name></score-part>
    <score-part id="P2"><part-name>LH</part-name></score-part>
  </part-list>
  <part id="P1">
    <measure number="1">
      <attributes><divisions>1</divisions><time><beats>3</beats><beat-type>4</beat-type></time></attributes>
      <direction><sound tempo="120"/></direction>
      <note><pitch><step>C</step><octave>5</octave></pitch><duration>1</duration><voice>1</voice></note>
      <direction><sound tempo="60"/></direction>
      <note><pitch><step>D</step><octave>5</octave></pitch><duration>1</duration><voice>1</voice></note>
      <note><pitch><step>E</step><octave>5</octave></pitch><duration>1</duration><voice>1</voice></note>
    </measure>
  </part>
  <part id="P2">
    <measure number="1">
      <attributes><divisions>1</divisions><time><beats>3</beats><beat-type>4</beat-type></time></attributes>
      <note><pitch><step>C</step><octave>3</octave></pitch><duration>1</duration><voice>1</voice></note>
      <note><pitch><step>D</step><octave>3</octave></pitch><duration>1</duration><voice>1</voice></note>
      <note><pitch><step>E</step><octave>3</octave></pitch><duration>1</duration><voice>1</voice></note>
    </measure>
  </part>
</score-partwise>`;

    const res = await importer.importFromXmlString(xml, 'tempo.musicxml', {
      includeVerovioTimemap: false,
    });
    const rhStarts = res.timelineIR.performanceNotes
      .filter((n) => n.trackId.startsWith('P1'))
      .map((n) => n.startMicros);
    const lhStarts = res.timelineIR.performanceNotes
      .filter((n) => n.trackId.startsWith('P2'))
      .map((n) => n.startMicros);

    expect(rhStarts).toEqual([0, 500_000, 1_500_000]);
    expect(lhStarts).toEqual([0, 500_000, 1_500_000]);
  });

  it('repeats multiple independent non-volta repeat sections cleanly', async () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="4.0">
  <part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list>
  <part id="P1">
    <measure number="1">
      <attributes><divisions>1</divisions><time><beats>1</beats><beat-type>4</beat-type></time></attributes>
      <barline location="left"><repeat direction="forward"/></barline>
      <note><pitch><step>C</step><octave>4</octave></pitch><duration>1</duration><voice>1</voice></note>
    </measure>
    <measure number="2">
      <note><pitch><step>D</step><octave>4</octave></pitch><duration>1</duration><voice>1</voice></note>
      <barline location="right"><repeat direction="backward"/></barline>
    </measure>
    <measure number="3">
      <barline location="left"><repeat direction="forward"/></barline>
      <note><pitch><step>E</step><octave>4</octave></pitch><duration>1</duration><voice>1</voice></note>
    </measure>
    <measure number="4">
      <note><pitch><step>F</step><octave>4</octave></pitch><duration>1</duration><voice>1</voice></note>
      <barline location="right"><repeat direction="backward"/></barline>
    </measure>
  </part>
</score-partwise>`;

    const res = await importer.importFromXmlString(xml, 'two-repeats.musicxml', {
      includeVerovioTimemap: false,
    });
    expect(res.timelineIR.repeatOccurrences.map((r) => r.measureStart)).toEqual([
      0, 1, 0, 1, 2, 3, 2, 3,
    ]);
    expect(res.timelineIR.performanceNotes.map((n) => n.midiPitch)).toEqual([
      60, 62, 60, 62, 64, 65, 64, 65,
    ]);
  });

  it('rejects oversized MXL archives exceeding 32 MB before full allocation', async () => {
    const bigPayload = new Uint8Array(33 * 1024 * 1024);
    bigPayload.fill(0x41); // 'A', highly compressible for ZIP bomb test
    const bombMxl = zipSync({
      'score.musicxml': bigPayload,
    });
    await expect(importer.importFromBytes(bombMxl, 'bomb.mxl')).rejects.toThrow(
      /maximum uncompressed size limit/i,
    );
  });

  it('keeps fill="none" and stroke inheritance on Verovio hairpins and renders continuous pedals across systems', async () => {
    const rawSample = '<svg viewBox="0 0 100 100"><g class="hairpin"><polyline fill="none" stroke-width="18" points="10,20 80,10 10,0"/></g></svg>';
    const themed = sanitizeAndThemeScoreSvg(rawSample);
    expect(themed).toContain('svg polyline:not([fill="none"])');
    expect(themed).toContain('fill: none !important;');
    expect(themed).toContain('svg polyline');
    expect(themed).toContain('stroke: currentColor;');

    let measures = '';
    for (let m = 1; m <= 6; m++) {
      const brk = m === 4 ? '<print new-system="yes"/>' : '';
      const attrs =
        m === 1
          ? '<attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time><staves>2</staves><clef number="1"><sign>G</sign><line>2</line></clef><clef number="2"><sign>F</sign><line>4</line></clef></attributes>'
          : '';
      const ped =
        m === 1
          ? '<direction placement="below"><direction-type><pedal type="start" line="yes" sign="no"/></direction-type><staff>2</staff></direction>'
          : '<direction placement="below"><direction-type><pedal type="change" line="yes"/></direction-type><staff>2</staff></direction>';
      const stop =
        m === 6
          ? '<direction placement="below"><direction-type><pedal type="stop" line="yes"/></direction-type><staff>2</staff></direction>'
          : '';
      measures += `<measure number="${m}">${brk}${attrs}<note><pitch><step>C</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>whole</type><staff>1</staff></note><backup><duration>4</duration></backup>${ped}<note><pitch><step>C</step><octave>3</octave></pitch><duration>4</duration><voice>2</voice><type>whole</type><staff>2</staff></note>${stop}</measure>`;
    }
    const xml = `<?xml version="1.0" encoding="UTF-8"?><score-partwise version="3.1"><part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list><part id="P1">${measures}</part></score-partwise>`;

    const vrv = await renderScoreWithVerovio(xml, { preferEncodedBreaks: true });
    const svg = vrv.svgs[0]!;
    const drawnPedals = svg.match(/<g\b[^>]*class="pedal">(?:\s|\n)*(?:<rect|<use|<g\b[^>]*class="pedal bounding-box")/g) ?? [];
    expect(drawnPedals.length).toBeGreaterThanOrEqual(5);
  });

  it('renders pedals across both systems of DEMO_PIANO_MUSICXML (line brackets and sign-only)', async () => {
    const demoSource = await readFile(resolve(process.cwd(), 'src/renderer/demo/demoScore.ts'), 'utf8');
    const demoMatch = demoSource.match(/export const DEMO_PIANO_MUSICXML = `([\s\S]*?)`;/);
    expect(demoMatch).not.toBeNull();
    const demoXml = demoMatch![1]!;

    const countNonEmptyPedalsPerSystem = (svg: string): number[] => {
      const sysParts = svg.split(/class="system"/).slice(1);
      return sysParts.map((sysSlice) => {
        const pedalGroups = sysSlice.match(/<g[^>]*class="pedal"[^>]*>[\s\S]*?<\/g>/g) ?? [];
        return pedalGroups.filter((g) => /<(?:rect|use|path)\b/.test(g)).length;
      });
    };

    const demoVrv = await renderScoreWithVerovio(demoXml, { preferEncodedBreaks: true });
    const demoCounts = countNonEmptyPedalsPerSystem(demoVrv.svgs[0]!);
    expect(demoCounts.length).toBe(2);
    expect(demoCounts[0]).toBeGreaterThanOrEqual(3);
    expect(demoCounts[1]).toBeGreaterThanOrEqual(3);

    const signOnlyXml = demoXml.replace(/\s+line="yes"/g, '');
    const signVrv = await renderScoreWithVerovio(signOnlyXml, { preferEncodedBreaks: true });
    const signSysParts = signVrv.svgs[0]!.split(/class="system"/).slice(1);
    expect(signSysParts.length).toBe(2);
    for (const sysSlice of signSysParts) {
      const useCount = (sysSlice.match(/<g[^>]*class="pedal"[^>]*>[\s\S]*?<use\b/g) ?? []).length;
      expect(useCount).toBeGreaterThanOrEqual(3);
    }
  });

  it('honors direct <measure><sound tempo="..."/> child elements in global tempo integration', async () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="3.1">
  <part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list>
  <part id="P1">
    <measure number="1">
      <attributes>
        <divisions>1</divisions>
        <time><beats>2</beats><beat-type>4</beat-type></time>
        <clef><sign>G</sign><line>2</line></clef>
      </attributes>
      <sound tempo="60"/>
      <note><pitch><step>C</step><octave>4</octave></pitch><duration>1</duration><voice>1</voice><type>quarter</type></note>
      <note><pitch><step>D</step><octave>4</octave></pitch><duration>1</duration><voice>1</voice><type>quarter</type></note>
    </measure>
  </part>
</score-partwise>`;

    const res = await importer.importFromXmlString(xml, 'direct-sound-tempo.musicxml', {
      includeVerovioTimemap: true,
    });
    expect(res.timelineIR.tempoMap[0]?.bpm).toBe(60);
    expect(res.timelineIR.performanceNotes.map((n) => n.startMicros)).toEqual([0, 1_000_000]);
  });

  it('extracts MXL manifest rootfiles even when full-path has no .xml/.musicxml extension', async () => {
    const scoreXml = `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="3.1">
  <part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list>
  <part id="P1">
    <measure number="1">
      <attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>G</sign><line>2</line></clef></attributes>
      <note><pitch><step>E</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>whole</type></note>
    </measure>
  </part>
</score-partwise>`;
    const containerXml =
      '<?xml version="1.0" encoding="UTF-8"?><container><rootfiles><rootfile full-path="score_payload"/></rootfiles></container>';
    const mxl = zipSync({
      'META-INF/container.xml': strToU8(containerXml),
      score_payload: strToU8(scoreXml),
    });

    const res = await importer.importFromBytes(mxl, 'extensionless.mxl', {
      includeVerovioTimemap: false,
    });
    expect(res.scoreAsset.format).toBe('mxl');
    expect(res.timelineIR.performanceNotes[0]?.midiPitch).toBe(64);
  });
});
