/**
 * Minimal RIFF/sfbk SoundFont 2.01 fixture used exclusively by unit tests and
 * P0 SpessaSynth parity verification (not bundled into application runtime).
 */
export function createMinimalTestSf2(): ArrayBuffer {
  const sampleRate = 44100;
  const freq = 440;
  const cycles = 4;
  const loopLen = Math.round((cycles * sampleRate) / freq); // ~401 samples -> integer cycles
  const loopFreq = (cycles * sampleRate) / loopLen;
  const attackLen = Math.round(sampleRate * 0.02);
  const loopStart = attackLen;
  const loopEnd = attackLen + loopLen;
  const tailPad = 64;
  const pcmLen = loopEnd + tailPad;

  const pcm = new Int16Array(pcmLen);
  for (let i = 0; i < loopEnd; i++) {
    const t = i / sampleRate;
    const env = i < 64 ? i / 64 : 1;
    const val = (Math.sin(2 * Math.PI * loopFreq * t) * 0.7 + Math.sin(4 * Math.PI * loopFreq * t) * 0.25) * env;
    pcm[i] = Math.round(val * 28000);
  }

  const bytes = new Uint8Array(64 * 1024);
  const view = new DataView(bytes.buffer);
  let pos = 0;

  const fourcc = (s: string) => {
    for (let i = 0; i < 4; i++) bytes[pos++] = s.charCodeAt(i) & 0xff;
  };
  const u8 = (v: number) => { bytes[pos++] = v & 0xff; };
  const u16 = (v: number) => { view.setUint16(pos, v, true); pos += 2; };
  const i16 = (v: number) => { view.setInt16(pos, v, true); pos += 2; };
  const u32 = (v: number) => { view.setUint32(pos, v >>> 0, true); pos += 4; };
  const fixed = (s: string, len: number) => {
    for (let i = 0; i < len; i++) bytes[pos + i] = i < s.length ? s.charCodeAt(i) & 0x7f : 0;
    pos += len;
  };
  const chunk = (id: string, body: () => void) => {
    fourcc(id);
    const szPos = pos;
    u32(0);
    const start = pos;
    body();
    if ((pos - start) % 2 !== 0) u8(0);
    view.setUint32(szPos, pos - start, true);
  };
  const list = (id: string, body: () => void) => {
    fourcc('LIST');
    const szPos = pos;
    u32(0);
    const start = pos;
    fourcc(id);
    body();
    view.setUint32(szPos, pos - start, true);
  };

  fourcc('RIFF');
  const riffSzPos = pos;
  u32(0);
  const riffStart = pos;
  fourcc('sfbk');

  list('INFO', () => {
    chunk('ifil', () => { u16(2); u16(1); });
    chunk('isng', () => fixed('EMU8000\0', 8));
    chunk('INAM', () => fixed('TestTone\0\0', 10));
  });

  list('sdta', () => {
    chunk('smpl', () => {
      for (let i = 0; i < pcm.length; i++) i16(pcm[i]!);
    });
  });

  list('pdta', () => {
    chunk('phdr', () => {
      fixed('Test Piano', 20); u16(0); u16(0); u16(0); u32(0); u32(0); u32(0);
      fixed('EOP', 20); u16(0); u16(0); u16(1); u32(0); u32(0); u32(0);
    });
    chunk('pbag', () => { u16(0); u16(0); u16(1); u16(0); });
    chunk('pmod', () => fixed('', 10));
    chunk('pgen', () => { u16(41); u16(0); u16(0); u16(0); });
    chunk('inst', () => {
      fixed('Test Inst', 20); u16(0);
      fixed('EOI', 20); u16(2);
    });
    chunk('ibag', () => { u16(0); u16(0); u16(4); u16(0); u16(8); u16(0); });
    chunk('imod', () => fixed('', 10));
    chunk('igen', () => {
      u16(34); i16(-10000);
      u16(36); i16(1000);
      u16(37); i16(960);
      u16(38); i16(-1800);
      u16(43); u16(0x7f00);
      u16(58); u16(69);
      u16(54); u16(1);
      u16(53); u16(0);
      u16(0); u16(0);
    });
    chunk('shdr', () => {
      fixed('SineA4', 20);
      u32(0); u32(loopEnd); u32(loopStart); u32(loopEnd);
      u32(sampleRate); u8(69); u8(0); u16(0); u16(1);
      fixed('EOS', 20);
      u32(0); u32(0); u32(0); u32(0); u32(0); u8(0); u8(0); u16(0); u16(0);
    });
  });

  view.setUint32(riffSzPos, pos - riffStart, true);
  return bytes.slice(0, pos).buffer;
}
