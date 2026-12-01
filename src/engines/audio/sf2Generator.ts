/**
 * Generates a compact, spec-compliant SoundFont 2.01 (RIFF/sfbk) acoustic-style
 * harmonic piano soundbank in pure TypeScript (CC0 / zero external assets).
 * Used as the zero-network default piano fallback for AUD-01 and deterministic tests.
 */

const SAMPLE_RATE = 44100;

interface ZoneDef {
  name: string;
  rootMidi: number;
  lowKey: number;
  highKey: number;
}

const PIANO_ZONES: readonly ZoneDef[] = [
  { name: 'Piano_A1', rootMidi: 33, lowKey: 0, highKey: 39 },
  { name: 'Piano_C3', rootMidi: 48, lowKey: 40, highKey: 53 },
  { name: 'Piano_C4', rootMidi: 60, lowKey: 54, highKey: 65 },
  { name: 'Piano_C5', rootMidi: 72, lowKey: 66, highKey: 77 },
  { name: 'Piano_C6', rootMidi: 84, lowKey: 78, highKey: 89 },
  { name: 'Piano_C7', rootMidi: 96, lowKey: 90, highKey: 127 },
];

function midiToHz(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

/**
 * Synthesizes a mono 16-bit PCM sample with a hammer attack transient and an
 * integer-period phase-aligned loop section so SoundFont looping has zero clicks.
 */
function buildPianoSample(rootMidi: number): {
  pcm: Int16Array;
  loopStart: number;
  loopEnd: number;
} {
  const freq = midiToHz(rootMidi);
  // Choose an integer number of cycles for the loop so phase wraps seamlessly
  const cyclesPerLoop = Math.max(4, Math.round((freq * 0.06)));
  const loopLen = Math.max(64, Math.round((cyclesPerLoop * SAMPLE_RATE) / freq));
  // Effective exact loop frequency that fits loopLen integer samples cleanly
  const loopFreq = (cyclesPerLoop * SAMPLE_RATE) / loopLen;

  const attackLen = Math.round(SAMPLE_RATE * 0.045); // 45ms hammer transient
  const tailPadding = 64; // SF2 spec requires >= 46 zero samples after dwEnd
  const loopStart = attackLen;
  const loopEnd = attackLen + loopLen;
  const pcm = new Int16Array(loopEnd + tailPadding);

  // Harmonic weights tuned for mellow-bright upright/grand character
  const maxHarmonic = Math.min(12, Math.floor((SAMPLE_RATE * 0.42) / loopFreq));
  const brightness = Math.max(0.35, 1 - (rootMidi - 33) / 96);

  for (let i = 0; i < loopEnd; i++) {
    const t = i / SAMPLE_RATE;
    const isAttack = i < attackLen;
    const hammerEnv = isAttack ? Math.exp(-t * 55) : 0;

    let value = 0;
    let weightSum = 0;
    for (let h = 1; h <= maxHarmonic; h++) {
      const baseWeight = Math.pow(1 / h, 1.15 + (1 - brightness) * 0.45);
      // Extra upper-harmonic brightness only during initial hammer strike
      const attackBoost = isAttack ? 1 + hammerEnv * Math.min(2.5, h * 0.35) : 1;
      const w = baseWeight * attackBoost;
      value += w * Math.sin(2 * Math.PI * loopFreq * h * t);
      weightSum += w;
    }

    // Gentle fade-in over first 1.5ms to prevent click at sample start
    const fadeIn = i < 66 ? i / 66 : 1;
    // Crossfade last 64 samples of attack into start of loop if needed;
    // since phase uses exact loopFreq, i=attackLen has continuous phase with i=loopEnd!
    const normalized = (value / Math.max(1e-6, weightSum)) * fadeIn * 0.85;
    pcm[i] = Math.max(-32767, Math.min(32767, Math.round(normalized * 32767)));
  }

  return { pcm, loopStart, loopEnd };
}

class BinaryWriter {
  private buf: Uint8Array;
  private view: DataView;
  private pos = 0;

  constructor(initialSize = 256 * 1024) {
    this.buf = new Uint8Array(initialSize);
    this.view = new DataView(this.buf.buffer);
  }

  private ensure(extra: number): void {
    if (this.pos + extra <= this.buf.length) return;
    let newLen = this.buf.length * 2;
    while (newLen < this.pos + extra) newLen *= 2;
    const next = new Uint8Array(newLen);
    next.set(this.buf.subarray(0, this.pos));
    this.buf = next;
    this.view = new DataView(this.buf.buffer);
  }

  get length(): number {
    return this.pos;
  }

  writeFourCC(fourcc: string): void {
    this.ensure(4);
    for (let i = 0; i < 4; i++) {
      this.buf[this.pos++] = fourcc.charCodeAt(i) & 0xff;
    }
  }

  writeU8(v: number): void {
    this.ensure(1);
    this.buf[this.pos++] = v & 0xff;
  }

  writeI8(v: number): void {
    this.ensure(1);
    this.view.setInt8(this.pos++, v);
  }

  writeU16(v: number): void {
    this.ensure(2);
    this.view.setUint16(this.pos, v, true);
    this.pos += 2;
  }

  writeI16(v: number): void {
    this.ensure(2);
    this.view.setInt16(this.pos, v, true);
    this.pos += 2;
  }

  writeU32(v: number): void {
    this.ensure(4);
    this.view.setUint32(this.pos, v >>> 0, true);
    this.pos += 4;
  }

  writeFixedString(str: string, byteLen: number): void {
    this.ensure(byteLen);
    for (let i = 0; i < byteLen; i++) {
      this.buf[this.pos + i] = i < str.length ? str.charCodeAt(i) & 0x7f : 0;
    }
    this.pos += byteLen;
  }

  writeZStringEven(str: string): void {
    const rawLen = str.length + 1;
    const paddedLen = rawLen % 2 === 0 ? rawLen : rawLen + 1;
    this.writeFixedString(str, paddedLen);
  }

  writeInt16Array(arr: Int16Array): void {
    this.ensure(arr.length * 2);
    for (let i = 0; i < arr.length; i++) {
      this.view.setInt16(this.pos, arr[i] ?? 0, true);
      this.pos += 2;
    }
  }

  patchU32(offset: number, value: number): void {
    this.view.setUint32(offset, value >>> 0, true);
  }

  toArrayBuffer(): ArrayBuffer {
    return this.buf.slice(0, this.pos).buffer;
  }
}

function writeChunk(w: BinaryWriter, id: string, writeBody: () => void): void {
  w.writeFourCC(id);
  const sizeOffset = w.length;
  w.writeU32(0);
  const start = w.length;
  writeBody();
  if ((w.length - start) % 2 !== 0) {
    w.writeU8(0);
  }
  w.patchU32(sizeOffset, w.length - start);
}

function writeList(w: BinaryWriter, listType: string, writeBody: () => void): void {
  w.writeFourCC('LIST');
  const sizeOffset = w.length;
  w.writeU32(0);
  const start = w.length;
  w.writeFourCC(listType);
  writeBody();
  w.patchU32(sizeOffset, w.length - start);
}

/**
 * Builds and returns a complete SoundFont 2.01 (.sf2) ArrayBuffer containing
 * a multi-zone Acoustic Grand Piano (Bank 0, Program 0).
 */
export function generateBuiltInPianoSf2(): ArrayBuffer {
  const samples = PIANO_ZONES.map((zone) => ({
    zone,
    ...buildPianoSample(zone.rootMidi),
  }));

  const w = new BinaryWriter();
  w.writeFourCC('RIFF');
  const riffSizeOffset = w.length;
  w.writeU32(0);
  const riffStart = w.length;
  w.writeFourCC('sfbk');

  // INFO list
  writeList(w, 'INFO', () => {
    writeChunk(w, 'ifil', () => {
      w.writeU16(2);
      w.writeU16(1);
    });
    writeChunk(w, 'isng', () => w.writeZStringEven('EMU8000'));
    writeChunk(w, 'INAM', () => w.writeZStringEven('Fermata Built-in Piano'));
    writeChunk(w, 'ISFT', () => w.writeZStringEven('Fermata SF2 Generator'));
  });

  // Compute sample offsets in sample frames (not bytes)
  const sampleOffsets: Array<{ start: number; end: number; loopStart: number; loopEnd: number }> = [];
  let cursor = 0;
  for (const s of samples) {
    sampleOffsets.push({
      start: cursor,
      end: cursor + s.loopEnd,
      loopStart: cursor + s.loopStart,
      loopEnd: cursor + s.loopEnd,
    });
    cursor += s.pcm.length;
  }

  // sdta list
  writeList(w, 'sdta', () => {
    writeChunk(w, 'smpl', () => {
      for (const s of samples) {
        w.writeInt16Array(s.pcm);
      }
    });
  });

  // pdta list
  writeList(w, 'pdta', () => {
    // phdr: 1 preset + terminal EOP
    writeChunk(w, 'phdr', () => {
      w.writeFixedString('Acoustic Grand Piano', 20);
      w.writeU16(0); // wPreset
      w.writeU16(0); // wBank
      w.writeU16(0); // wPresetBagNdx
      w.writeU32(0);
      w.writeU32(0);
      w.writeU32(0);

      w.writeFixedString('EOP', 20);
      w.writeU16(0);
      w.writeU16(0);
      w.writeU16(1); // terminal pbag index
      w.writeU32(0);
      w.writeU32(0);
      w.writeU32(0);
    });

    // pbag: 1 preset bag + terminal
    writeChunk(w, 'pbag', () => {
      w.writeU16(0); // wGenNdx
      w.writeU16(0); // wModNdx
      w.writeU16(1); // terminal gen index
      w.writeU16(0); // terminal mod index
    });

    // pmod: terminal empty modulator (10 bytes)
    writeChunk(w, 'pmod', () => {
      w.writeFixedString('', 10);
    });

    // pgen: instrument=0 (gen 41) + terminal
    writeChunk(w, 'pgen', () => {
      w.writeU16(41); // instrument
      w.writeU16(0);
      w.writeU16(0);
      w.writeU16(0);
    });

    // inst: 1 instrument + terminal EOI
    writeChunk(w, 'inst', () => {
      w.writeFixedString('Fermata Piano', 20);
      w.writeU16(0); // wInstBagNdx
      w.writeFixedString('EOI', 20);
      w.writeU16(PIANO_ZONES.length + 1); // 1 global zone + N key zones
    });

    // ibag: 1 global zone (3 gens) + N key zones (4 gens each) + terminal
    const globalGenCount = 4;
    const perZoneGenCount = 4;
    writeChunk(w, 'ibag', () => {
      // Global zone
      w.writeU16(0);
      w.writeU16(0);
      // Key zones
      for (let i = 0; i < PIANO_ZONES.length; i++) {
        w.writeU16(globalGenCount + i * perZoneGenCount);
        w.writeU16(0);
      }
      // Terminal bag
      w.writeU16(globalGenCount + PIANO_ZONES.length * perZoneGenCount);
      w.writeU16(0);
    });

    // imod: terminal empty modulator (10 bytes)
    writeChunk(w, 'imod', () => {
      w.writeFixedString('', 10);
    });

    // igen: envelope defaults + key zones + terminal
    writeChunk(w, 'igen', () => {
      // Global zone envelope shaping for crisp piano attack & natural sustain/decay
      w.writeU16(34); // attackVolEnv (-10000 tc = ~3ms)
      w.writeI16(-10000);
      w.writeU16(36); // decayVolEnv (1200 tc = 2.0s)
      w.writeI16(1200);
      w.writeU16(37); // sustainVolEnv (960 cB = -96 dB floor -> decays smoothly)
      w.writeI16(960);
      w.writeU16(38); // releaseVolEnv (-1800 tc = ~0.35s)
      w.writeI16(-1800);

      // Per-key-range zones (sampleID MUST be last generator in each bag)
      for (let i = 0; i < PIANO_ZONES.length; i++) {
        const z = PIANO_ZONES[i]!;
        w.writeU16(43); // keyRange
        w.writeU16((z.lowKey & 0xff) | ((z.highKey & 0xff) << 8));
        w.writeU16(58); // overridingRootKey
        w.writeU16(z.rootMidi);
        w.writeU16(54); // sampleModes (1 = loop continuously during envelope)
        w.writeU16(1);
        w.writeU16(53); // sampleID
        w.writeU16(i);
      }

      // Terminal generator
      w.writeU16(0);
      w.writeU16(0);
    });

    // shdr: N sample headers + terminal EOS (46 bytes each)
    writeChunk(w, 'shdr', () => {
      for (let i = 0; i < samples.length; i++) {
        const s = samples[i]!;
        const off = sampleOffsets[i]!;
        w.writeFixedString(s.zone.name, 20);
        w.writeU32(off.start);
        w.writeU32(off.end);
        w.writeU32(off.loopStart);
        w.writeU32(off.loopEnd);
        w.writeU32(SAMPLE_RATE);
        w.writeU8(s.zone.rootMidi);
        w.writeI8(0); // chCorrection
        w.writeU16(0); // wSampleLink
        w.writeU16(1); // monoSample
      }

      // Terminal EOS header
      w.writeFixedString('EOS', 20);
      w.writeU32(0);
      w.writeU32(0);
      w.writeU32(0);
      w.writeU32(0);
      w.writeU32(0);
      w.writeU8(0);
      w.writeI8(0);
      w.writeU16(0);
      w.writeU16(0);
    });
  });

  w.patchU32(riffSizeOffset, w.length - riffStart);
  return w.toArrayBuffer();
}
