import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Pause, Play, Repeat, RotateCcw } from 'lucide-react';
import { resolveCompositionTiming } from '@core/model/timing';
import { t } from '../locale';
import { useProjectStore } from '../store/useProjectStore';
import { markTrim, stepFrame } from './transportActions';
import './transport.css';

function timecode(us: number) {
  const ms = Math.round(Math.max(0, us) / 1000);
  return [Math.floor(ms / 60000), Math.floor(ms / 1000) % 60]
    .map(n => String(n).padStart(2, '0')).join(':') + '.' + String(ms % 1000).padStart(3, '0');
}

function waveform(channels: Float32Array[]) {
  const count = 2048;
  const length = channels[0]?.length ?? 0;
  const bins = new Float32Array(count);
  for (const samples of channels) {
    for (let i = 0; i < length; i++) {
      const bin = Math.floor(i * count / length);
      bins[bin] = Math.max(bins[bin]!, Math.abs(samples[i]!));
    }
  }
  return Array.from(bins, (v, i) => 'M' + i + ' ' + (-v) + 'V' + v).join('');
}

export function TransportBar() {
  const timeline = useProjectStore(s => s.timeline);
  const project = useProjectStore(s => s.project);
  const playing = useProjectStore(s => s.isPlaying);
  const loop = useProjectStore(s => s.loopEnabled);
  const position = useProjectStore(s => s.currentMicros);
  const audio = useProjectStore(s => s.preparedExternalAudio);
  const { seekToMicros, togglePlay, updateProject } = useProjectStore.getState();
  const { leadInMicros: lead, totalDurationMicros: duration } = resolveCompositionTiming(project, timeline);
  const start = project.trim.startMicros;
  const end = project.trim.endMicros ?? duration;
  const first = timeline?.performanceNotes[0];
  const external = project.audio.source === 'external';
  const offset = project.audio.audioOffsetMs;
  const wave = useMemo(() => external && audio ? waveform(audio.pcm.channels) : '', [external, audio]);
  const ruler = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(1);
  const edit = useRef<number | null>(null);
  const drag = useRef<{ x: number; offset: number } | null>(null);
  const begin = () => { edit.current ??= useProjectStore.getState().beginContinuousEdit(); };
  const finish = () => {
    if (edit.current === null) return;
    const state = useProjectStore.getState();
    state.endContinuousEdit(edit.current);
    edit.current = null;
    if (drag.current && state.project.audio.audioOffsetMs !== drag.current.offset) void state.resyncLiveAudio();
    drag.current = null;
  };
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => setWidth(Math.max(1, Math.round(entry!.contentRect.width))));
    observer.observe(ruler.current!);
    return () => { observer.disconnect(); finish(); };
  }, []);
  const { density, measures } = useMemo(() => {
    const bins = new Uint32Array(Math.ceil(width / 3));
    const measures: Array<{ x: number; number: number }> = [];
    let last = -40;
    for (const m of timeline?.repeatOccurrences ?? []) {
      const x = (lead + m.startMicros) * width / duration;
      if (x - last < 38 || x > width - 24) continue;
      measures.push({ x, number: m.measureStart + 1 });
      last = x;
    }
    for (const note of timeline?.performanceNotes ?? []) {
      const index = Math.floor((lead + note.startMicros) * bins.length / duration);
      if (index < bins.length) bins[index]!++;
    }
    const peak = Math.max(1, ...bins);
    const density = Array.from(bins, (n, i) => n ? 'M' + (i * 3 + 1) + ' 20V' + (20 - 19 * Math.sqrt(n / peak)) : '').join('');
    return { density, measures };
  }, [timeline, lead, duration, width]);
  const pct = (time: number) => (time / Math.max(1, duration) * 100) + '%';
  const clock = t('Clock: {source}', {
    source: t(project.audio.source === 'silent' || project.audio.muted ? 'Frame wall' : 'Web Audio master'),
  });
  return (
    <footer className="transport shrink-0 select-none border-t border-[#252D40] bg-[#11141C] px-5 py-2">
      <div className="mb-1.5 flex items-center gap-1 text-[11px] tabular-nums text-[#AFBBD2]">
        <button disabled={!timeline} title={t('Rewind to trim start (Home)')} onClick={() => seekToMicros(start)}><RotateCcw /></button>
        <button disabled={!timeline} title={t('Previous frame (←)')} onClick={() => stepFrame(-1)}><ChevronLeft /></button>
        <button disabled={!timeline} className="play" title={t('Play / Pause (Space)')} onClick={() => void togglePlay()}>{playing ? <Pause /> : <Play />}</button>
        <button disabled={!timeline} title={t('Next frame (→)')} onClick={() => stepFrame(1)}><ChevronRight /></button>
        <button disabled={!timeline} title={t('Loop selection')} aria-pressed={loop}
          onClick={() => useProjectStore.setState({ loopEnabled: !loop })}><Repeat /></button>
        <span className="ml-2 font-mono text-xs text-[#DAE6FC]">{timecode(position)} / {timecode(duration)}</span>
        <span className="ml-auto text-[#8899B5]">{clock}{external && ' · ' + offset + ' ms'}</span>
        {first && <button title={t('First note')} onClick={() => seekToMicros(lead + first.startMicros)}>
          <span className="text-[#72DDC3]">◆</span> {t('First note')}
        </button>}
        {(['in', 'out'] as const).map(edge => <button key={edge} disabled={!timeline}
          title={t(edge === 'in' ? 'Trim in' : 'Trim out')} onClick={() => markTrim(edge)}>
          <b className="text-[#EDBB73]">{edge === 'in' ? 'I' : 'O'}</b> {timecode(edge === 'in' ? start : end)}
        </button>)}
      </div>
      <div ref={ruler} className="relative rounded bg-[#1B2231]">
        <div className="relative h-9" title={t('Note density')}>
          {measures.map(m => <span key={m.x} style={{ left: m.x }} className="absolute h-full border-l border-[#39455C] pl-1 text-[10px] text-[#99A7C2]">{m.number}</span>)}
          <svg width="100%" height="20" className="absolute bottom-0"><path d={density} stroke="#669FC7" strokeWidth="2" /></svg>
          {first && <span className="absolute top-0 -translate-x-1/2 text-[10px] text-[#72DDC3]" style={{ left: pct(lead + first.startMicros) }}>◆</span>}
          <input type="range" aria-label={t('Playback position')} min={0} max={duration || 1} step="any"
            disabled={!timeline} value={position} aria-valuetext={timecode(position)} onChange={e => seekToMicros(e.target.valueAsNumber)}
            onPointerUp={e => e.currentTarget.blur()} />
        </div>
        {wave && audio && <div className="relative h-5 touch-none overflow-hidden border-t border-[#30394C] cursor-ew-resize"
          title={t('Drag recording to align')}
          onPointerDown={e => {
            if (e.button !== 0 || drag.current) return;
            begin();
            drag.current = { x: e.clientX, offset };
            e.currentTarget.setPointerCapture(e.pointerId);
          }}
          onPointerMove={e => {
            if (!drag.current || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
            const delta = (e.clientX - drag.current.x) * duration / width / 1000;
            const next = Math.max(-2000, Math.min(2000, Math.round(drag.current.offset + delta)));
            if (next !== offset) updateProject(d => { d.audio.audioOffsetMs = next; });
          }} onLostPointerCapture={finish}>
          <svg className="absolute" style={{ left: pct(lead + offset * 1000), width: pct(audio.durationSeconds * 1e6) }}
            height="20" viewBox="0 -1 2048 2" preserveAspectRatio="none"><path d={wave} stroke="#72D2BD" /></svg>
        </div>}
        <div className="pointer-events-none absolute inset-y-0 left-0 bg-black/50" style={{ width: pct(start) }} />
        <div className="pointer-events-none absolute inset-y-0 right-0 bg-black/50" style={{ left: pct(end) }} />
        <div className="pointer-events-none absolute inset-y-0 w-px bg-white" style={{ left: pct(position) }} />
        {(['in', 'out'] as const).map(edge => <input type="range" key={edge} className={'trim ' + edge}
          aria-label={t(edge === 'in' ? 'Trim in' : 'Trim out')} min={0} max={duration || 1} step="any"
          disabled={!timeline} value={edge === 'in' ? start : end} aria-valuetext={timecode(edge === 'in' ? start : end)}
          onPointerDown={e => {
            e.currentTarget.setPointerCapture(e.pointerId);
            begin();
          }} onLostPointerCapture={finish} onBlur={finish}
          onChange={e => markTrim(edge, e.currentTarget.valueAsNumber)} />)}
      </div>
    </footer>
  );
}
