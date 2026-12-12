import { expect, it } from 'vitest';
import { applyLook, chordGain, keyLightEnvelope, LOOKS } from '@core/model/looks';
import { createDefaultProjectDocument } from '@core/model/project';
import { parseProjectDocument, serializeProjectDocument } from '@core/model/persistence';

it.each([...LOOKS, 'Portrait glow'] as const)('applies %s without moving notes or replacing media', (look) => {
  const doc = createDefaultProjectDocument();
  const v = doc.visual;
  v.waterfall.keyboard.minMidiPitch = 36;
  v.waterfall.speedPxPerSecond = 410;
  v.layout.gapPx = 15;
  doc.audio.audioOffsetMs = 320;
  const before = structuredClone(doc);
  applyLook(v, look);
  const after = parseProjectDocument(serializeProjectDocument(doc));
  expect(after.visual.layout).toEqual(before.visual.layout);
  expect(after.visual.waterfall.keyboard.minMidiPitch).toBe(36);
  expect(after.visual.waterfall.speedPxPerSecond).toBe(410);
  expect(after.visual.background).toEqual(before.visual.background);
  expect(after.audio.audioOffsetMs).toBe(320);
  expect(after.trim).toEqual(before.trim);
  expect(after.visual.bloom.enabled).toBe(look === 'Nocturne' || look === 'Portrait glow');
});

it('evaluates the same strike, shoulder and release after a seek', () => {
  const shoulder = keyLightEnvelope(0.13, 1);
  expect(keyLightEnvelope(0, 1)).toBeGreaterThan(shoulder);
  expect(shoulder).toBeGreaterThan(keyLightEnvelope(1, 1));
  expect(keyLightEnvelope(1.5, 0)).toBe(0);
  expect(keyLightEnvelope(0.13, 0.5)).toBeCloseTo(shoulder * 0.5);
  expect(keyLightEnvelope(0.13, 1)).toBe(shoulder);
});

it('keeps isolated notes and attenuates only local chord clusters', () => {
  const keys = Array(128).fill(false);
  keys.fill(true, 60, 66);
  expect(chordGain(keys, 80)).toBe(1);
  const gain = chordGain(keys, 62);
  expect(gain).toBeLessThan(0.5);
  const tails = Float32Array.from(keys, Number);
  keys.fill(false);
  expect(chordGain(keys, 62, tails)).toBeCloseTo(gain);
  tails.fill(0.1);
  expect(chordGain(keys, 62, tails)).toBeGreaterThan(gain);
});
