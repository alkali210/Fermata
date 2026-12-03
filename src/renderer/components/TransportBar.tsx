import { Pause, Play, RotateCcw } from 'lucide-react';
import { resolveCompositionTiming } from '@core/model/timing';
import { asCompositionMicros } from '@core/time/clock';
import { t } from '../locale';
import { useProjectStore } from '../store/useProjectStore';

function formatTimecode(micros: number): string {
  const totalSec = Math.max(0, micros / 1_000_000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${secs.toFixed(1).padStart(4, '0')}`;
}

export function TransportBar() {
  const timeline = useProjectStore((s) => s.timeline);
  const project = useProjectStore((s) => s.project);
  const isPlaying = useProjectStore((s) => s.isPlaying);
  const currentMicros = useProjectStore((s) => s.currentMicros);
  const togglePlay = useProjectStore((s) => s.togglePlay);
  const seekToMicros = useProjectStore((s) => s.seekToMicros);
  const updateProject = useProjectStore((s) => s.updateProject);

  const timing = resolveCompositionTiming(project, timeline);
  const durationUs = timing.totalDurationMicros;
  const displayMicros = Math.min(currentMicros, durationUs);
  const trimStartUs = Math.min(project.trim.startMicros, durationUs);
  const trimEndUs = Math.min(project.trim.endMicros ?? durationUs, durationUs);
  const trimOutMinUs = Math.min(durationUs, trimStartUs + 100_000);
  const trimOutStepUs = 50_000;
  const maxReachableTrimOutUs =
    trimOutMinUs >= durationUs
      ? durationUs
      : trimOutMinUs + Math.floor((durationUs - trimOutMinUs) / trimOutStepUs) * trimOutStepUs;

  return (
    <footer className="flex min-h-[70px] shrink-0 flex-wrap items-center gap-3 border-t border-[#222838] bg-[#11141C] px-3 py-1.5 select-none">
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          disabled={!timeline}
          onClick={() => seekToMicros(trimStartUs)}
          title={t('Rewind to trim start (Home)')}
          className="rounded-md border border-[#262C3D] bg-[#181C27] p-2 text-[#C8D0E0] transition hover:bg-[#1F2534] disabled:opacity-35"
        >
          <RotateCcw className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          disabled={!timeline}
          onClick={() => void togglePlay()}
          title={t('Play / Pause (Space)')}
          className="flex h-8 w-8 items-center justify-center rounded-md bg-[#5BC0EB] text-[#0B0D12] transition hover:bg-[#77CCE0] disabled:opacity-35"
        >
          {isPlaying ? <Pause className="h-4 w-4" /> : <Play className="ml-0.5 h-4 w-4" />}
        </button>
      </div>

      <div className="w-28 shrink-0 font-mono text-xs tabular-nums text-[#E8ECF4]">
        <span>{formatTimecode(displayMicros)}</span>
        <span className="text-[#667085]"> / {formatTimecode(durationUs)}</span>
      </div>

      <div className="flex flex-1 flex-col gap-1.5">
        <input
          type="range"
          aria-label={t('Playback position')}
          min={0}
          max={Math.max(1, durationUs)}
          step={10000}
          disabled={!timeline}
          value={Math.min(currentMicros, durationUs)}
          onChange={(e) => seekToMicros(Number(e.target.value))}
          className="h-1.5 w-full cursor-pointer accent-[#5BC0EB] disabled:opacity-40"
        />
        <div className="flex items-center justify-between text-[11px] tabular-nums text-[#7F889C]">
          <label className="flex items-center gap-1.5">
            <span>{t('Trim in')}</span>
            <input
              type="range"
              min={0}
              max={Math.max(0, trimEndUs - 100_000)}
              step={50_000}
              disabled={!timeline}
              value={trimStartUs}
              onChange={(e) => {
                const v = Number(e.target.value);
                updateProject((d) => {
                  d.trim.startMicros = asCompositionMicros(v);
                }, false);
              }}
              className="h-1 w-16 xl:w-24 cursor-pointer accent-[#E8B86D]"
            />
            <span className="font-mono text-[#C8D0E0]">{formatTimecode(trimStartUs)}</span>
          </label>

          <span className="hidden md:inline text-[#667085]">
            {t('Clock: {source}', {
              source: t(project.audio.source === 'silent' || project.audio.muted ? 'Frame wall' : 'Web Audio master'),
            })}
            {project.audio.source === 'external' ? ` (${project.audio.audioOffsetMs >= 0 ? '+' : ''}${project.audio.audioOffsetMs} ms)` : ''}
          </span>

          <label className="flex items-center gap-1.5">
            <span>{t('Trim out')}</span>
            <input
              type="range"
              min={trimOutMinUs}
              max={Math.max(100_000, durationUs)}
              step={trimOutStepUs}
              disabled={!timeline}
              value={trimEndUs}
              onChange={(e) => {
                const v = Number(e.target.value);
                updateProject((d) => {
                  d.trim.endMicros = v >= maxReachableTrimOutUs ? null : asCompositionMicros(v);
                }, false);
              }}
              className="h-1 w-16 xl:w-24 cursor-pointer accent-[#E8B86D]"
            />
            <span className="font-mono text-[#C8D0E0]">{formatTimecode(trimEndUs)}</span>
          </label>
        </div>
      </div>
    </footer>
  );
}
