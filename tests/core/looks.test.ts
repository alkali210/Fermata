import { expect, it } from 'vitest';
import { applyLook, chordGain, LOOKS } from '@core/model/looks';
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

it('keeps isolated notes and attenuates only local chord clusters', () => {
  const keys = Array(128).fill(false);
  keys.fill(true, 60, 66);
  expect(chordGain(keys, 80)).toBe(1);
  expect(chordGain(keys, 62)).toBeLessThan(0.8);
});
