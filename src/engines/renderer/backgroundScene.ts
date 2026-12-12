import { getNotesInWindow, getPedalStateAt, type TimelineIR } from '@core/model/timeline';
import aurora from '../../../examples/scenes/aurora.mjs?raw';

// Only modules selected in this session can run. Project JSON contains no code.
const sources = new Map([['aurora-v1', aurora]]);

export function hasScene(sceneId: string): boolean {
  return sources.has(sceneId);
}

export async function registerScene(file: File): Promise<string> {
  if (!file.size || file.size > 8 * 1024 * 1024) throw new Error('Choose a nonempty scene module up to 8 MiB.');
  const bytes = await file.arrayBuffer();
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const id = Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
  sources.set(id, new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  return id;
}

export function sceneFrame(timeline: TimelineIR, compositionMicros: number, leadInMicros: number) {
  const perfMicros = compositionMicros - leadInMicros;
  const notes = getNotesInWindow(timeline, perfMicros - 2_000_000, perfMicros)
    .map(({ midiPitch, velocity, startMicros, endMicros }) => ({ midiPitch, velocity, startMicros, endMicros }));
  return {
    compositionMicros, perfMicros, time: compositionMicros / 1e6, performanceTime: perfMicros / 1e6,
    activeNotes: notes.filter(n => n.endMicros > perfMicros),
    recentNotes: notes.filter(n => n.startMicros > perfMicros - 2_000_000),
    pedal: getPedalStateAt(timeline, perfMicros) / 127,
  };
}

export function openScene(sceneId: string, width: number, height: number) {
  const source = sources.get(sceneId);
  if (!source) throw new Error('Select the original scene module in Stage to enable it.');
  const host = document.createElement('iframe');
  host.hidden = true;
  host.sandbox.add('allow-scripts');
  const { port1, port2 } = new MessageChannel();
  let sequence = 0;
  let closed = false;
  let pending: { resolve: (b: ImageBitmap) => void; reject: (error: Error) => void; timer: number } | undefined;

  function dispose(error = new Error('Scene closed.')) {
    if (closed) return;
    closed = true;
    window.clearTimeout(pending?.timer);
    pending?.reject(error);
    pending = undefined;
    port1.close();
    port2.close();
    host.remove();
  }

  port1.onmessage = ({ data }) => {
    const bitmap = data?.bitmap;
    if (!pending || data.id !== sequence || !(bitmap instanceof ImageBitmap) ||
        bitmap.width !== width || bitmap.height !== height) {
      bitmap?.close();
      dispose(new Error(data?.error || 'Invalid scene frame.'));
      return;
    }
    window.clearTimeout(pending.timer);
    pending.resolve(bitmap);
    pending = undefined;
  };
  host.onload = () => {
    if (!closed) host.contentWindow?.postMessage(null, '*', [port2]);
  };
  host.src = './scene-host.html';
  document.body.append(host);

  function frameAt(compositionMicros: number, timeline: TimelineIR, leadInMicros: number) {
    return new Promise<ImageBitmap>((resolve, reject) => {
      if (closed || pending) throw new Error('Scene unavailable.');
      const id = ++sequence;
      const timer = window.setTimeout(() => dispose(new Error('Scene frame timed out.')), 10000);
      pending = { resolve, reject, timer };
      port1.postMessage({ id, width, height, source: id === 1 ? source : undefined,
        frame: sceneFrame(timeline, compositionMicros, leadInMicros) });
    });
  }
  return { frameAt, dispose: () => dispose() };
}
