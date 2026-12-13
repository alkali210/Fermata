import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import {
  ChevronDown,
  ChevronUp,
  Eye,
  EyeOff,
  Film,
  Layers,
  Music2,
  Plus,
  Sparkles,
  Volume2,
  VolumeX,
  Waves,
  X,
} from 'lucide-react';
import { buildDefaultExportFileName } from '@core/model/filename';
import {
  createDefaultVisualPreset,
  CONTACT_STYLES,
  DEFAULT_MEDIA_BACKGROUND_COLOR,
  DEFAULT_MEDIA_BACKGROUND_OPACITY,
  EXPORT_FORMATS,
  getNoteGradientColors,
  getProjectTracks,
  HIT_LINE_BEAM_STYLES,
  LIGHT_BAND_STYLES,
  MAX_SCORE_SYSTEMS_PER_PAGE,
  MEDIA_FADE_EDGES,
  MIN_SCORE_SYSTEMS_PER_PAGE,
  recommendVideoBitrate,
  resolveTrackNoteGradient,
  SCORE_BACKPLATE_STYLES,
  SCORE_LAYER_POSITIONS,
  STAGE_COLOR_MODES,
  STAGE_GRADIENT_PALETTES,
  STAGE_GRADIENT_PRESETS,
  VIDEO_BITRATE_RANGE_MBPS,
  WATERFALL_NOTE_GRADIENT_STYLES,
  WATERFALL_NOTE_STYLES,
  type ExportFormatKey,
  type StageGradientPreset,
  type WaterfallNoteGradientStyle,
} from '@core/model/project';
import { applyLook, LOOKS, resetKeyboardAppearance, resetNoteAppearance, type Look } from '@core/model/looks';
import { resolveStageGradientStops } from '@core/model/stageColor';
import { clampKeyboardOffsets, resolveStageLayout, squareCoverPlacement } from '@core/model/stageLayout';
import { resolveCompositionTiming } from '@core/model/timing';
import { getVoiceTrackLayout } from '@core/model/timeline';
import { OVERLAY_STYLES, PARTICLE_STYLES, usesStardustEmitters } from '@core/model/visualState';
import { rationalToNumber } from '@core/time/rational';
import { hasScene, registerScene } from '@engines/renderer/backgroundScene';
import { probeExactExportConfig, type ExactExportProbeResult } from '@engines/export/codecProbe';
import { formatTrackName, localizeDiagnostic, t } from '../locale';
import { sharedAudioEngine, useProjectStore } from '../store/useProjectStore';

export type InspectorTabId = 'stage' | 'score' | 'waterfall' | 'fx' | 'audio' | 'export';

interface InspectorPanelProps {
  activeTab: InspectorTabId;
  onChangeTab: (tab: InspectorTabId) => void;
}

const EXPORT_FORMAT_LABELS: Record<ExportFormatKey, string> = {
  'mp4:h264': 'MP4 (H.264 + AAC)',
  'mp4:h265': 'MP4 (HEVC + AAC)',
  'mp4:av1': 'MP4 (AV1 + AAC)',
  'webm:vp9': 'WebM (VP9 + Opus)',
  'webm:av1': 'WebM (AV1 + Opus)',
};
const EXPORT_FORMAT_KEYS = Object.keys(EXPORT_FORMATS) as ExportFormatKey[];

const TABS: Array<{ id: InspectorTabId; label: string; icon: ReactNode }> = [
  { id: 'stage', label: 'Stage', icon: <Layers className="h-3.5 w-3.5" /> },
  { id: 'score', label: 'Score', icon: <Music2 className="h-3.5 w-3.5" /> },
  { id: 'waterfall', label: 'Notes', icon: <Waves className="h-3.5 w-3.5" /> },
  { id: 'fx', label: 'FX', icon: <Sparkles className="h-3.5 w-3.5" /> },
  { id: 'audio', label: 'Audio', icon: <Volume2 className="h-3.5 w-3.5" /> },
  { id: 'export', label: 'Export', icon: <Film className="h-3.5 w-3.5" /> },
];

function Section({ title, children, onReset }: { title: string; children: ReactNode; onReset?: () => void }) {
  return (
    <div className="border-b border-[#1E2433] px-4 py-3.5 last:border-b-0">
      <div className="mb-2.5 flex items-center justify-between">
        <h3 className="text-xs font-semibold text-[#D6DCEB]">{title}</h3>
        {onReset && <button type="button" className="text-[11px] text-[#82C9EC] hover:underline"
          aria-label={title + ' · ' + t('Reset group')} onClick={onReset}>{t('Reset group')}</button>}
      </div>
      <div className="space-y-2.5">{children}</div>
    </div>
  );
}

function ChoiceRow<T extends string>({
  label, value, options, labels, onChange,
}: {
  label: string;
  value: T;
  options: readonly T[];
  labels: Record<T, string>;
  onChange: (next: T) => void;
}) {
  return (
    <label className="flex items-center justify-between gap-2 text-xs">
      <span className="text-[#959FB3]">{label}</span>
      <select
        value={value}
        onChange={(e) => onChange(options[e.currentTarget.selectedIndex]!)}
        className="studio-select"
      >
        {options.map((option) => <option key={option} value={option}>{t(labels[option])}</option>)}
      </select>
    </label>
  );
}

function useContinuousHistoryEdit() {
  const editIdRef = useRef<number | null>(null);

  const end = () => {
    if (editIdRef.current !== null) {
      useProjectStore.getState().endContinuousEdit(editIdRef.current);
      editIdRef.current = null;
    }
  };

  const begin = () => {
    if (editIdRef.current === null) {
      editIdRef.current = useProjectStore.getState().beginContinuousEdit();
    }
  };

  useEffect(() => end, []);

  return { begin, end };
}

function SliderRow({
  label,
  value,
  min,
  max,
  step,
  suffix = '',
  hint,
  action,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  suffix?: string;
  hint?: string;
  action?: ReactNode;
  onChange: (next: number) => void;
}) {
  const inputId = useId();
  const hintId = useId();
  const { begin, end } = useContinuousHistoryEdit();
  const [draft, setDraft] = useState<string | null>(null);
  const formattedValue = `${Number.isInteger(step) ? value : value.toFixed(2)}${suffix}`;
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-2 text-xs">
        <label htmlFor={inputId} className="text-[#959FB3]">{label}</label>
        <div className="flex items-center gap-2">
          {action}
          <span className="flex items-center gap-1 font-mono text-[11px] text-[#ABB6CE]">
            <input type="number" disabled={min === max} min={min} max={max} step={step}
              aria-label={t('{label} value', { label })}
              className="w-16 rounded border border-[#31394D] bg-[#11141C] px-1 py-0.5 text-right text-[#E2E7F2] focus:border-[#5BC0EB]"
              value={draft ?? Number(value.toFixed(4))}
              onChange={(e) => setDraft(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.currentTarget.value = String(value);
                  e.currentTarget.blur();
                } else if (e.key === 'Enter') e.currentTarget.blur();
              }}
              onBlur={(e) => {
                const next = e.currentTarget.valueAsNumber;
                setDraft(null);
                if (draft !== null && Number.isFinite(next) && next !== value) {
                  const rounded = Number((min + Math.round((next - min) / step) * step).toFixed(6));
                  onChange(Math.max(min, Math.min(max, rounded)));
                }
              }} />
            {suffix}
          </span>
        </div>
      </div>
      <input
        id={inputId}
        type="range"
        min={min}
        max={max}
        step={step}
        disabled={min === max}
        aria-valuetext={formattedValue}
        aria-describedby={hint ? hintId : undefined}
        value={value}
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          begin();
        }}
        onLostPointerCapture={end}
        onBlur={end}
        onChange={(e) => onChange(Number(e.target.value))}
        className="h-1 w-full cursor-pointer accent-[#5BC0EB] disabled:cursor-default disabled:opacity-50"
      />
      {hint && (
        <p id={hintId} className="text-[11px] text-[#737C90]">{hint}</p>
      )}
    </div>
  );
}

function NumberStepperRow({
  label,
  value,
  min,
  max,
  step = 1,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  onChange: (next: number) => void;
}) {
  const inputId = useId();
  const [draft, setDraft] = useState(String(value));

  useEffect(() => {
    setDraft(String(value));
  }, [value]);

  const commit = (raw: number) => {
    if (!Number.isFinite(raw)) {
      setDraft(String(value));
      return;
    }
    const clamped = Math.max(min, Math.min(max, Math.round(raw)));
    setDraft(String(clamped));
    if (clamped !== value) {
      onChange(clamped);
    }
  };

  return (
    <div className="flex items-center justify-between gap-2 text-xs">
      <label htmlFor={inputId} className="text-[#959FB3]">{label}</label>
      <div className="flex items-stretch overflow-hidden rounded border border-[#2B3346] bg-[#0B0D12] focus-within:border-[#5BC0EB]">
        <input
          id={inputId}
          type="text"
          inputMode="numeric"
          role="spinbutton"
          aria-valuemin={min}
          aria-valuemax={max}
          aria-valuenow={value}
          value={draft}
          onChange={(e) => {
            const rawText = e.target.value;
            if (!/^\d*$/.test(rawText)) return;
            setDraft(rawText);
            if (rawText !== '') {
              const parsed = Number.parseInt(rawText, 10);
              if (parsed >= min && parsed <= max && parsed !== value) {
                onChange(parsed);
              }
            }
          }}
          onBlur={() => commit(Number.parseInt(draft, 10))}
          onKeyDown={(e) => {
            if (e.key === 'ArrowUp') {
              e.preventDefault();
              commit(value + step);
            } else if (e.key === 'ArrowDown') {
              e.preventDefault();
              commit(value - step);
            } else if (e.key === 'Enter') {
              e.preventDefault();
              commit(Number.parseInt(draft, 10));
            }
          }}
          className="w-10 bg-transparent px-2 py-1 text-center font-mono tabular-nums text-[#E2E7F2] outline-none"
        />
        <div className="flex flex-col border-l border-[#2B3346]">
          <button
            type="button"
            disabled={value >= max}
            aria-label={t('Increase {label}', { label })}
            onClick={() => commit(value + step)}
            className="flex flex-1 items-center justify-center px-1.5 text-[#959FB3] transition hover:bg-[#1E2433] hover:text-[#ECEFF7] disabled:cursor-default disabled:opacity-35 disabled:hover:bg-transparent disabled:hover:text-[#959FB3]"
          >
            <ChevronUp className="h-2.5 w-2.5" />
          </button>
          <button
            type="button"
            disabled={value <= min}
            aria-label={t('Decrease {label}', { label })}
            onClick={() => commit(value - step)}
            className="flex flex-1 items-center justify-center border-t border-[#2B3346] px-1.5 text-[#959FB3] transition hover:bg-[#1E2433] hover:text-[#ECEFF7] disabled:cursor-default disabled:opacity-35 disabled:hover:bg-transparent disabled:hover:text-[#959FB3]"
          >
            <ChevronDown className="h-2.5 w-2.5" />
          </button>
        </div>
      </div>
    </div>
  );
}

function PlacementRows({ zone }: { zone: 'score' | 'media' }) {
  const rect = useProjectStore((s) => s.project.visual.layout[zone]);
  const updateProject = useProjectStore((s) => s.updateProject);
  const fullHeight = zone === 'score' && rect.heightRatio < 1 ? (
    <button type="button" title={t('Fill stage height with score')}
      className="rounded border border-[#2B3346] bg-[#181C27] px-1.5 py-0.5 text-[10px] text-[#C8D0E0] transition hover:bg-[#222838]"
      onClick={() => updateProject((d) => {
        d.visual.layout.score.heightRatio = 1;
        d.visual.layout.score.offsetYRatio = 0;
      })}>
      {t('Full')}
    </button>
  ) : undefined;
  const row = (field: keyof typeof rect, label: string, min: number, action?: ReactNode) => (
    <SliderRow label={label} value={rect[field] * 100} min={min} max={100} step={0.1} suffix="%" action={action}
      onChange={(val) => updateProject((d) => { d.visual.layout[zone][field] = val / 100; })} />
  );
  return (
    <>
      {row('widthRatio', zone === 'score' ? t('Score width') : t('Media width'), 5)}
      {row('heightRatio', zone === 'score' ? t('Score height') : t('Media height'), 5, fullHeight)}
      {row('offsetXRatio', t('Horizontal position'), -100)}
      {row('offsetYRatio', t('Vertical position'), -100)}
    </>
  );
}

function ToggleRow({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <label className="flex cursor-pointer items-center justify-between text-xs">
      <span className="text-[#959FB3]">{label}</span>
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        className="h-3.5 w-3.5 cursor-pointer accent-[#5BC0EB]"
      />
    </label>
  );
}

function ColorRow({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (hex: string) => void;
}) {
  const { begin, end } = useContinuousHistoryEdit();
  return (
    <label className="flex items-center justify-between text-xs">
      <span className="text-[#959FB3]">{label}</span>
      <div className="flex items-center gap-2">
        <span className="font-mono text-[11px] text-[#7D879C]">{value}</span>
        <input
          type="color"
          value={value}
          onFocus={begin}
          onBlur={end}
          onChange={(e) => onChange(e.target.value)}
          className="h-5 w-7 cursor-pointer rounded border border-[#2B3346] bg-transparent p-0"
        />
      </div>
    </label>
  );
}

const STAGE_GRADIENT_PRESET_LABELS: Record<StageGradientPreset, string> = {
  prism: 'Prism',
  dusk: 'Dusk',
  'sapphire-ruby': 'Sapphire & ruby',
  'aurora-mist': 'Aurora mist',
  'solar-gold': 'Solar gold',
  custom: 'Custom',
};

const NOTE_GRADIENT_LABELS: Record<WaterfallNoteGradientStyle, string> = {
  solid: 'Solid (track color)',
  track: 'Track highlight',
  sunset: 'Sunset',
  aurora: 'Aurora',
  ocean: 'Ocean',
  orchid: 'Orchid',
  custom: 'Custom gradient',
};

function TrackColorInput({
  value,
  title,
  onChange,
}: {
  value: string;
  title: string;
  onChange: (hex: string) => void;
}) {
  const { begin, end } = useContinuousHistoryEdit();
  return (
    <input
      type="color"
      value={value}
      onFocus={begin}
      onBlur={end}
      onChange={(e) => onChange(e.target.value)}
      title={title}
      className="h-5 w-6 cursor-pointer rounded border border-[#2B3346] bg-transparent p-0"
    />
  );
}

export function InspectorPanel({ activeTab, onChangeTab }: InspectorPanelProps) {
  const project = useProjectStore((s) => s.project);
  const timeline = useProjectStore((s) => s.timeline);
  const soundFontBuffer = useProjectStore((s) => s.soundFontBuffer);
  const soundFontName = useProjectStore((s) => s.soundFontName);
  const externalAudioName = useProjectStore((s) => s.externalAudioName);
  const backgroundImageName = useProjectStore((s) => s.backgroundImageName);
  const codecReport = useProjectStore((s) => s.codecReport);
  const isExporting = useProjectStore((s) => s.isExporting);
  const exportProgress = useProjectStore((s) => s.exportProgress);
  const exportError = useProjectStore((s) => s.exportError);
  const lastExportResult = useProjectStore((s) => s.lastExportResult);

  const updateProject = useProjectStore((s) => s.updateProject);
  const rerenderVerovioScore = useProjectStore((s) => s.rerenderVerovioScore);
  const setSplitVoices = useProjectStore((s) => s.setSplitVoices);
  const toggleTrackVisible = useProjectStore((s) => s.toggleTrackVisible);
  const toggleTrackMuted = useProjectStore((s) => s.toggleTrackMuted);
  const setTrackColor = useProjectStore((s) => s.setTrackColor);
  const setTrackNoteGradientStyle = useProjectStore((s) => s.setTrackNoteGradientStyle);
  const setTrackNoteGradientColor = useProjectStore((s) => s.setTrackNoteGradientColor);
  const setAspectRatioPreset = useProjectStore((s) => s.setAspectRatioPreset);
  const setFpsPreset = useProjectStore((s) => s.setFpsPreset);
  const setExportFormat = useProjectStore((s) => s.setExportFormat);
  const loadSoundFontBytes = useProjectStore((s) => s.loadSoundFontBytes);
  const clearSoundFont = useProjectStore((s) => s.clearSoundFont);
  const loadExternalAudioBytes = useProjectStore((s) => s.loadExternalAudioBytes);
  const loadBackgroundImageBytes = useProjectStore((s) => s.loadBackgroundImageBytes);
  const resyncLiveAudio = useProjectStore((s) => s.resyncLiveAudio);
  const probeCodecs = useProjectStore((s) => s.probeCodecs);
  const startExport = useProjectStore((s) => s.startExport);
  const cancelExport = useProjectStore((s) => s.cancelExport);

  const sceneRequest = useRef(0);
  useEffect(() => () => { sceneRequest.current++; }, [activeTab, project.visual.background.kind, project.score]);
  const [mediaPickerError, setMediaPickerError] = useState<string | null>(null);
  const [codecMatrix, setCodecMatrix] = useState<Partial<Record<ExportFormatKey, ExactExportProbeResult>>>({});

  const v = project.visual;
  const missingScene = v.background.kind === 'scene' && !hasScene(v.background.sceneId);
  const tracks = getProjectTracks(project);
  const sourceTracks = activeTab === 'waterfall' && timeline
    ? (project.splitVoices ? getVoiceTrackLayout(timeline) : timeline).tracks
    : [];
  const timing = resolveCompositionTiming(project, timeline);
  const isPortrait = project.export.height > project.export.width;
  const stage = activeTab === 'stage' ? resolveStageLayout(v.layout, project.export.width, project.export.height) : null;
  const cover = stage ? squareCoverPlacement(v.layout, project.export.width, project.export.height) : null;
  const minKeyboardOffset = Math.ceil(stage?.minOffsetPx ?? 0);
  const maxKeyboardOffsetX = Math.floor(stage?.maxOffsetXPx ?? 0);
  const maxKeyboardOffsetY = Math.floor(stage?.maxOffsetYPx ?? 0);
  const currentKeyboardOffsetX = Math.min(maxKeyboardOffsetX, Math.max(minKeyboardOffset, Math.round(stage?.offsetXPx ?? 0)));
  const centerKeyboardOffsetX = Math.round((minKeyboardOffset + maxKeyboardOffsetX) / 2);

  const activeFormat = `${project.export.container}:${project.export.videoCodec}` as ExportFormatKey;
  useEffect(() => {
    let cancelled = false;
    const { width, height, fps, videoBitrate, audioBitrate } = project.export;
    const probe = async (key: ExportFormatKey) => {
      const format = EXPORT_FORMATS[key];
      const result = await probeExactExportConfig({
        ...format,
        width,
        height,
        fps,
        videoBitrate: key === activeFormat
          ? videoBitrate
          : recommendVideoBitrate({ width, height, fps, videoCodec: format.videoCodec }),
        audioBitrate,
      });
      return [key, result] as const;
    };
    void Promise.all(EXPORT_FORMAT_KEYS.map(probe)).then((results) => {
      if (!cancelled) setCodecMatrix(Object.fromEntries(results));
    });
    return () => {
      cancelled = true;
    };
  }, [
    project.export.width,
    project.export.height,
    project.export.fps.numerator,
    project.export.fps.denominator,
    project.export.videoBitrate,
    project.export.audioBitrate,
    activeFormat,
  ]);

  const activeCodecSupport = codecMatrix[activeFormat];

  const handleStartExport = async () => {
    if (!timeline) return;
    const defaultName = buildDefaultExportFileName(
      project.score?.fileName,
      project.title,
      project.export.container,
    );
    const chosen = await window.fermata.chooseExportPath({
      container: project.export.container,
      defaultName,
    });
    if (!chosen) return;
    await startExport(chosen.targetPath);
  };

  return (
    <aside className="flex w-[310px] lg:w-[340px] xl:w-[360px] shrink-0 flex-col border-l border-[#222838] bg-[#11141C]">
      <nav className="grid grid-cols-6 border-b border-[#222838] bg-[#0E1118]">
        {TABS.map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => onChangeTab(tab.id)}
            className={`flex flex-col items-center gap-1 py-2.5 text-[11px] transition ${
              activeTab === tab.id
                ? 'border-b-2 border-[#5BC0EB] bg-[#161B26] font-medium text-[#ECEFF7]'
                : 'text-[#7F889C] hover:text-[#C8D0E0]'
            }`}
          >
            {tab.icon}
            <span>{t(tab.label)}</span>
          </button>
        ))}
      </nav>

      <div key={activeTab} className="flex-1 overflow-y-auto">
        {stage && (
          <>
            <Section title={t('Built-in looks')}>
              <div className={isPortrait ? 'grid grid-cols-2 gap-1.5' : 'grid grid-cols-3 gap-1.5'}>
                {([...LOOKS, ...(isPortrait ? ['Portrait glow'] : [])] as Look[]).map((look) => (
                  <button key={look} type="button" onClick={() => updateProject((d) => applyLook(d.visual, look))}
                    className="rounded-md border border-[#303A51] bg-[#1A2030] py-2 text-xs text-[#DEE6F5] hover:border-[#75C9EB]">
                    <span className="mx-auto mb-1.5 block h-1 w-7 rounded-full"
                      style={{ background: { Reading: '#72DEFF', Nocturne: '#B8A3FF', Minimal: '#CDD5E3', 'Portrait glow': '#FFBC88' }[look] }} />
                    {t(look)}
                  </button>
                ))}
              </div>
            </Section>
            <Section title={t('Three-zone layout')}>
              <ToggleRow
                label={t('Show score zone')}
                checked={v.layout.score.visible}
                onChange={(val) =>
                  updateProject((d) => {
                    d.visual.layout.score.visible = val;
                  })
                }
              />
              <ToggleRow
                label={t('Show waterfall zone')}
                checked={v.layout.waterfall.visible}
                onChange={(val) =>
                  updateProject((d) => {
                    d.visual.layout.waterfall.visible = val;
                    if (!val && !d.visual.layout.keyboard.visible && d.visual.score.systemsPerPage > 1 && d.visual.layout.score.heightRatio < 0.85) {
                      d.visual.layout.score.heightRatio = 0.96;
                      d.visual.layout.score.offsetYRatio = 0;
                    }
                  })
                }
              />
              <ToggleRow
                label={t('Show keyboard zone')}
                checked={v.layout.keyboard.visible}
                onChange={(val) => {
                  updateProject((d) => {
                    d.visual.layout.keyboard.visible = val;
                    if (!val && !d.visual.layout.waterfall.visible && d.visual.score.systemsPerPage > 1 && d.visual.layout.score.heightRatio < 0.85) {
                      d.visual.layout.score.heightRatio = 0.96;
                      d.visual.layout.score.offsetYRatio = 0;
                    }
                    clampKeyboardOffsets(d.visual.layout, d.export.width, d.export.height);
                  });
                }}
              />
              {v.layout.keyboard.visible && (
                <SliderRow
                  label={t('Keyboard height')}
                  value={v.layout.keyboard.heightRatio}
                  min={0.08}
                  max={0.28}
                  step={0.01}
                  onChange={(val) =>
                    updateProject((d) => {
                      d.visual.layout.keyboard.heightRatio = val;
                      clampKeyboardOffsets(d.visual.layout, d.export.width, d.export.height);
                    })
                  }
                />
              )}
              <SliderRow
                label={t('Keyboard width')}
                value={Math.round(v.layout.keyboard.widthRatio * 100)}
                min={50}
                max={100}
                step={1}
                suffix="%"
                onChange={(val) =>
                  updateProject((d) => {
                    d.visual.layout.keyboard.widthRatio = val / 100;
                    clampKeyboardOffsets(d.visual.layout, d.export.width, d.export.height);
                  })
                }
              />
              <SliderRow
                label={t('Keyboard horizontal offset')}
                value={currentKeyboardOffsetX}
                min={minKeyboardOffset}
                max={maxKeyboardOffsetX}
                step={1}
                suffix=" px"
                hint={minKeyboardOffset === maxKeyboardOffsetX
                  ? t('Reduce keyboard width or add stage padding to shift horizontally.')
                  : undefined}
                action={maxKeyboardOffsetX > minKeyboardOffset ? (
                  <button
                    type="button"
                    disabled={currentKeyboardOffsetX === centerKeyboardOffsetX}
                    title={t('Center keyboard horizontally')}
                    onClick={() =>
                      updateProject((d) => {
                        d.visual.layout.keyboard.offsetXPx = centerKeyboardOffsetX;
                      })
                    }
                    className="rounded border border-[#2B3346] bg-[#181C27] px-1.5 py-0.5 text-[10px] text-[#C8D0E0] transition hover:bg-[#222838] disabled:cursor-default disabled:opacity-40"
                  >
                    {t('Center')}
                  </button>
                ) : undefined}
                onChange={(val) =>
                  updateProject((d) => {
                    d.visual.layout.keyboard.offsetXPx = val;
                  })
                }
              />
              <SliderRow
                label={t('Keyboard vertical offset')}
                value={Math.min(maxKeyboardOffsetY, Math.max(minKeyboardOffset, Math.round(stage.offsetYPx)))}
                min={minKeyboardOffset}
                max={maxKeyboardOffsetY}
                step={1}
                suffix=" px"
                onChange={(val) =>
                  updateProject((d) => {
                    d.visual.layout.keyboard.offsetYPx = val;
                  })
                }
              />
              <SliderRow
                label={t('Zone gap')}
                hint={t('At 0 px the zones can overlap. Higher values leave space below the score before notes appear.')}
                value={v.layout.gapPx}
                min={0}
                max={32}
                step={1}
                suffix=" px"
                onChange={(val) =>
                  updateProject((d) => {
                    d.visual.layout.gapPx = val;
                  })
                }
              />
              <SliderRow
                label={t('Stage padding')}
                value={v.layout.paddingPx}
                min={0}
                max={48}
                step={1}
                suffix=" px"
                onChange={(val) =>
                  updateProject((d) => {
                    d.visual.layout.paddingPx = val;
                    clampKeyboardOffsets(d.visual.layout, d.export.width, d.export.height);
                  })
                }
              />
            </Section>

            <Section title={t('Background')}>
              <div className="grid grid-cols-3 gap-1 rounded-md bg-[#0B0D12] p-1 text-[11px]">
                {(['solid', 'linear-gradient', 'radial-gradient', 'image', 'video', 'scene'] as const).map((kind) => (
                  <button
                    key={kind}
                    type="button"
                    aria-pressed={v.background.kind === kind}
                    onClick={() => {
                      if (kind === v.background.kind) return;
                      setMediaPickerError(null);
                      updateProject((d) => {
                        if (kind === 'solid') {
                          d.visual.background = { kind: 'solid', colorHex: '#101521' };
                        } else if (kind === 'linear-gradient') {
                          d.visual.background = {
                            kind: 'linear-gradient',
                            angleDegrees: 155,
                            stops: [
                              { position: 0, colorHex: '#0B0D12' },
                              { position: 1, colorHex: '#1C2541' },
                            ],
                          };
                        } else if (kind === 'radial-gradient') {
                          d.visual.background = {
                            kind: 'radial-gradient',
                            stops: [
                              { position: 0, colorHex: '#1A243B' },
                              { position: 1, colorHex: '#090B10' },
                            ],
                          };
                        } else if (kind === 'scene') {
                          d.visual.background = {
                            kind, sceneId: 'aurora-v1', sourcePath: '', fit: 'cover',
                            colorHex: DEFAULT_MEDIA_BACKGROUND_COLOR, opacity: 1, blurPx: 0,
                          };
                        } else {
                          const previous = d.visual.background;
                          d.visual.background = {
                            kind,
                            sourcePath: kind === 'image' ? backgroundImageName ?? '' : '',
                            fit: 'cover',
                            colorHex: previous.kind === 'image' || previous.kind === 'video'
                              ? previous.colorHex : DEFAULT_MEDIA_BACKGROUND_COLOR,
                            opacity: DEFAULT_MEDIA_BACKGROUND_OPACITY,
                            blurPx: 0,
                          };
                        }
                      });
                    }}
                    className={`rounded py-1 capitalize transition ${
                      v.background.kind === kind
                        ? 'bg-[#252D40] font-medium text-[#ECEFF7]'
                        : 'text-[#7F889C] hover:text-[#C8D0E0]'
                    }`}
                  >
                    {t(kind === 'linear-gradient' ? 'Linear' : kind === 'radial-gradient' ? 'Radial' : kind)}
                  </button>
                ))}
              </div>

              {v.background.kind === 'solid' && (
                <ColorRow
                  label={t('Background color')}
                  value={v.background.colorHex}
                  onChange={(hex) =>
                    updateProject((d) => {
                      if (d.visual.background.kind === 'solid') d.visual.background.colorHex = hex;
                    })
                  }
                />
              )}

              {(v.background.kind === 'linear-gradient' || v.background.kind === 'radial-gradient') && (
                <>
                  <ColorRow
                    label={t('Primary stop')}
                    value={v.background.stops[0]?.colorHex ?? '#0B0D12'}
                    onChange={(hex) =>
                      updateProject((d) => {
                        if (
                          d.visual.background.kind === 'linear-gradient' ||
                          d.visual.background.kind === 'radial-gradient'
                        ) {
                          if (d.visual.background.stops[0]) {
                            d.visual.background.stops[0].colorHex = hex;
                          }
                        }
                      })
                    }
                  />
                  <ColorRow
                    label={t('Secondary stop')}
                    value={v.background.stops[1]?.colorHex ?? '#1C2541'}
                    onChange={(hex) =>
                      updateProject((d) => {
                        if (
                          d.visual.background.kind === 'linear-gradient' ||
                          d.visual.background.kind === 'radial-gradient'
                        ) {
                          if (d.visual.background.stops[1]) {
                            d.visual.background.stops[1].colorHex = hex;
                          }
                        }
                      })
                    }
                  />
                  {v.background.kind === 'linear-gradient' && (
                    <SliderRow
                      label={t('Angle')}
                      value={v.background.angleDegrees}
                      min={0}
                      max={360}
                      step={1}
                      suffix="°"
                      onChange={(val) =>
                        updateProject((d) => {
                          if (d.visual.background.kind === 'linear-gradient') {
                            d.visual.background.angleDegrees = val;
                          }
                        })
                      }
                    />
                  )}
                </>
              )}

              {v.background.kind === 'scene' && (
                <div className="space-y-2">
                  <div className="truncate text-xs text-[#C8D0E0]">
                    {v.background.sceneId === 'aurora-v1' ? t('Aurora') : v.background.sourcePath}
                  </div>
                  <div className="flex gap-2 text-xs">
                    <label className="cursor-pointer rounded border border-[#2B3346] bg-[#181C27] px-2.5 py-1 focus-within:ring-1">
                      {t('Choose scene module')}
                      <input type="file" className="sr-only" accept=".mjs,.js" onChange={async (e) => {
                        const file = e.target.files?.[0];
                        e.target.value = '';
                        if (!file) return;
                        const request = ++sceneRequest.current;
                        const previous = useProjectStore.getState().project;
                        setMediaPickerError(null);
                        try {
                          const sceneId = await registerScene(file);
                          if (request !== sceneRequest.current || previous !== useProjectStore.getState().project) return;
                          updateProject(d => {
                            const bg = d.visual.background;
                            if (bg.kind === 'scene') {
                              bg.sourcePath = file.name;
                              bg.sceneId = sceneId;
                            }
                          });
                        } catch (error) {
                          if (request === sceneRequest.current) setMediaPickerError(localizeDiagnostic((error as Error).message));
                        }
                      }} />
                    </label>
                    <button type="button" className="text-[#7ADAF5] disabled:opacity-40"
                      disabled={v.background.sceneId === 'aurora-v1'} onClick={() => {
                        sceneRequest.current++;
                        setMediaPickerError(null);
                        updateProject(d => {
                          const bg = d.visual.background;
                          if (bg.kind === 'scene') {
                            bg.sceneId = 'aurora-v1';
                            bg.sourcePath = '';
                          }
                        });
                      }}>{t('Use Aurora')}</button>
                  </div>
                  <p className="text-[11px] text-[#959FB3]">{t('Choose a trusted standalone .mjs file. Select it again after restarting Fermata.')}</p>
                  {mediaPickerError && <p role="alert" className="text-xs text-rose-300">{mediaPickerError}</p>}
                </div>
              )}
              {(v.background.kind === 'image' || v.background.kind === 'video') && (
                <>
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-xs text-[#8B94A8]">
                      {v.background.kind === 'image'
                        ? (v.background.bytesBase64 && !v.background.sourcePath
                          ? t('Background image')
                          : backgroundImageName ?? t('No image selected'))
                        : v.background.sourcePath.split(/[/\\]/).pop() || t('No video selected')}
                    </span>
                    <button
                      type="button"
                      onClick={async () => {
                        if (v.background.kind === 'video') {
                          setMediaPickerError(null);
                          try {
                            const filePath = await window.fermata.chooseBackgroundVideo();
                            if (filePath) updateProject((draft) => {
                              if (draft.visual.background.kind === 'video') {
                                draft.visual.background.sourcePath = filePath;
                              }
                            });
                          } catch (err) {
                            setMediaPickerError(localizeDiagnostic((err as Error).message));
                          }
                        } else {
                          const file = await window.fermata.openFile('image');
                          if (file) loadBackgroundImageBytes(file.bytes, file.fileName, file.filePath);
                        }
                      }}
                      className="shrink-0 rounded border border-[#2B3346] bg-[#181C27] px-2.5 py-1 text-xs text-[#ECEFF7] hover:bg-[#222838]"
                    >
                      {t(v.background.kind === 'video' ? 'Choose video' : 'Choose image')}
                    </button>
                  </div>
                  {v.background.kind === 'video' && (
                    <p className="text-[11px] text-[#8B94A8]">{t('Loops with the timeline. Video audio is not used.')}</p>
                  )}
                  {v.background.kind === 'video' && mediaPickerError && (
                    <p role="alert" className="text-[11px] text-rose-300">{mediaPickerError}</p>
                  )}
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-[#959FB3]">{t('Media fit')}</span>
                    <div className="flex overflow-hidden rounded border border-[#2B3346] bg-[#0B0D12]">
                      {(['cover', 'contain'] as const).map((fit) => (
                        <button
                          key={fit}
                          type="button"
                          onClick={() =>
                            updateProject((d) => {
                              const bg = d.visual.background;
                              if (bg.kind === 'image' || bg.kind === 'video') bg.fit = fit;
                            })
                          }
                          className={`px-2.5 py-0.5 capitalize ${
                            (v.background.kind === 'image' || v.background.kind === 'video') &&
                            v.background.fit === fit
                              ? 'bg-[#252D40] text-[#ECEFF7]'
                              : 'text-[#7F889C]'
                          }`}
                        >
                          {t(fit)}
                        </button>
                      ))}
                    </div>
                  </div>
                </>
              )}
              {(v.background.kind === 'image' || v.background.kind === 'video' || v.background.kind === 'scene') && (
                <>
                  <ColorRow
                    label={t('Background color')}
                    value={v.background.colorHex}
                    onChange={(hex) =>
                      updateProject((d) => {
                        const bg = d.visual.background;
                        if ('sourcePath' in bg) bg.colorHex = hex;
                      })
                    }
                  />
                  <SliderRow
                    label={t('Media opacity')}
                    value={Math.round(v.background.opacity * 100)}
                    min={0}
                    max={100}
                    step={1}
                    suffix="%"
                    onChange={(val) =>
                      updateProject((d) => {
                        const bg = d.visual.background;
                        if ('sourcePath' in bg) bg.opacity = val / 100;
                      })
                    }
                  />
                  <SliderRow
                    label={t('Background blur')}
                    value={v.background.blurPx}
                    min={0}
                    max={24}
                    step={1}
                    suffix=" px"
                    onChange={(val) =>
                      updateProject((d) => {
                        const bg = d.visual.background;
                        if ('sourcePath' in bg) bg.blurPx = val;
                      })
                    }
                  />
                </>
              )}
            </Section>
            {'sourcePath' in v.background && (
              <Section title={t('Media placement')} onReset={() => updateProject((d) => {
                d.visual.layout.media = createDefaultVisualPreset().layout.media;
              })}>
                {cover && (
                  <button type="button"
                    className="w-full rounded border border-[#36435C] bg-[#181F2D] py-1.5 text-xs text-[#B9DFF1] hover:bg-[#222D40]"
                    title={t('Place three systems on the left with notes in front and no zone gap')}
                    onClick={() => updateProject((d) => {
                      const { layout, score } = d.visual;
                      Object.assign(layout.media, cover.media);
                      Object.assign(layout.score, cover.score);
                      layout.gapPx = 0;
                      score.systemsPerPage = 3;
                      score.layer = 'below-notes';
                      score.scale = 1;
                    })}>
                    {t('Square cover on right')}
                  </button>
                )}
                <PlacementRows zone="media" />
                <ChoiceRow label={t('Fade to background')} value={v.layout.media.fadeEdge}
                  options={MEDIA_FADE_EDGES}
                  labels={{ off: 'Off', left: 'Left', right: 'Right', top: 'Top', bottom: 'Bottom', all: 'All edges' }}
                  onChange={(edge) => updateProject((d) => { d.visual.layout.media.fadeEdge = edge; })} />
                {v.layout.media.fadeEdge !== 'off' && (
                  <SliderRow label={t('Fade width')} value={Math.round(v.layout.media.fadeRatio * 100)}
                    min={1} max={50} step={1} suffix="%"
                    onChange={(val) => updateProject((d) => { d.visual.layout.media.fadeRatio = val / 100; })} />
                )}
              </Section>
            )}
          </>
        )}

        {activeTab === 'score' && (
          <>
            <Section title={t('Transparent vector notation')}>
              <ToggleRow
                label={t('Dark mode ink invert')}
                checked={v.score.inverted}
                onChange={(val) => {
                  updateProject((d) => {
                    d.visual.score.inverted = val;
                  });
                  void rerenderVerovioScore();
                }}
              />
              <ColorRow
                label={t('Notation ink')}
                value={v.score.colorHex}
                onChange={(hex) => {
                  updateProject((d) => {
                    d.visual.score.colorHex = hex;
                  });
                  void rerenderVerovioScore();
                }}
              />
              <SliderRow
                label={t('Score opacity')}
                value={v.score.opacity}
                min={0.1}
                max={1}
                step={0.02}
                onChange={(val) =>
                  updateProject((d) => {
                    d.visual.score.opacity = val;
                  })
                }
              />
              <NumberStepperRow
                label={t('Systems per page')}
                value={v.score.systemsPerPage}
                min={MIN_SCORE_SYSTEMS_PER_PAGE}
                max={MAX_SCORE_SYSTEMS_PER_PAGE}
                onChange={(nextCount) =>
                  updateProject((d) => {
                    d.visual.score.systemsPerPage = nextCount;
                    if (
                      nextCount > 1 &&
                      !d.visual.layout.waterfall.visible &&
                      !d.visual.layout.keyboard.visible &&
                      d.visual.layout.score.heightRatio < 0.85
                    ) {
                      d.visual.layout.score.heightRatio = 0.96;
                      d.visual.layout.score.offsetYRatio = 0;
                    }
                  })
                }
              />
              <p className="text-[11px] text-[#959FB3]">{t('Drag the score in the preview to move it.')}</p>
              <PlacementRows zone="score" />
              <SliderRow
                label={t('Zoom scale')}
                value={v.score.scale}
                min={0.4}
                max={2.8}
                step={0.05}
                onChange={(val) =>
                  updateProject((d) => {
                    d.visual.score.scale = val;
                  })
                }
              />
              <ChoiceRow
                label={t('Score layer')}
                value={v.score.layer}
                options={SCORE_LAYER_POSITIONS}
                labels={{ 'above-notes': 'Above notes', 'below-notes': 'Below notes' }}
                onChange={(layer) =>
                  updateProject((d) => {
                    d.visual.score.layer = layer;
                  })
                }
              />
              <SliderRow
                label={t('Margin')}
                value={v.score.marginPx}
                min={0}
                max={48}
                step={1}
                suffix=" px"
                onChange={(val) =>
                  updateProject((d) => {
                    d.visual.score.marginPx = val;
                  })
                }
              />
              {project.score?.format === 'mscz' && project.score.engraving ? (
                <p className="text-[11px] text-[#8B94A8]">{t('Using native MuseScore Studio layout and engraving.')}</p>
              ) : (
                <ToggleRow
                  label={t('Preserve encoded system breaks')}
                  checked={v.score.preferEncodedSystemBreaks}
                  onChange={(val) => {
                    updateProject((d) => {
                      d.visual.score.preferEncodedSystemBreaks = val;
                    });
                    void rerenderVerovioScore();
                  }}
                />
              )}
            </Section>

            <Section title={t('Synchronized playback & backplate')}>
              <ToggleRow
                label={t('Highlight active notes')}
                checked={v.score.highlightEnabled}
                onChange={(val) =>
                  updateProject((d) => {
                    d.visual.score.highlightEnabled = val;
                  })
                }
              />
              <ColorRow
                label={t('Highlight color')}
                value={v.score.highlightColorHex}
                onChange={(hex) =>
                  updateProject((d) => {
                    d.visual.score.highlightColorHex = hex;
                  })
                }
              />
              <ToggleRow
                label={t('Playback cursor line')}
                checked={v.score.cursorEnabled}
                onChange={(val) =>
                  updateProject((d) => {
                    d.visual.score.cursorEnabled = val;
                  })
                }
              />
              <ColorRow
                label={t('Cursor color')}
                value={v.score.cursorColorHex}
                onChange={(hex) =>
                  updateProject((d) => {
                    d.visual.score.cursorColorHex = hex;
                  })
                }
              />
              <ToggleRow
                label={v.score.systemsPerPage > 1 ? t('Fade on page change') : t('Fade on line change')}
                checked={v.score.smoothScroll}
                onChange={(val) =>
                  updateProject((d) => {
                    d.visual.score.smoothScroll = val;
                  })
                }
              />
              <ToggleRow
                label={t('Translucent backplate')}
                checked={v.score.backplate.enabled}
                onChange={(val) =>
                  updateProject((d) => {
                    d.visual.score.backplate.enabled = val;
                  })
                }
              />
              {v.score.backplate.enabled && (
                <>
                  <ChoiceRow
                    label={t('Backplate material')}
                    value={v.score.backplate.style}
                    options={SCORE_BACKPLATE_STYLES}
                    labels={{ frosted: 'Frosted glass', 'liquid-glass': 'Liquid glass' }}
                    onChange={(style) =>
                      updateProject((d) => {
                        const bp = d.visual.score.backplate;
                        const prevStyle = bp.style;
                        bp.style = style;
                        if (prevStyle === 'frosted' && style === 'liquid-glass' && bp.opacity === 0.6 && bp.blurPx === 8) {
                          bp.opacity = 0.14;
                          bp.blurPx = 0;
                        } else if (prevStyle === 'liquid-glass' && style === 'frosted' && bp.opacity === 0.14 && bp.blurPx === 0) {
                          bp.opacity = 0.6;
                          bp.blurPx = 8;
                        }
                      })
                    }
                  />
                  <ToggleRow
                    label={t('Show backplate border')}
                    checked={v.score.backplate.borderEnabled}
                    onChange={(enabled) => updateProject((d) => { d.visual.score.backplate.borderEnabled = enabled; })}
                  />
                  <ColorRow
                    label={t('Backplate tint')}
                    value={v.score.backplate.colorHex}
                    onChange={(hex) =>
                      updateProject((d) => {
                        d.visual.score.backplate.colorHex = hex;
                      })
                    }
                  />
                  <SliderRow
                    label={t('Backplate opacity')}
                    value={v.score.backplate.opacity}
                    min={0}
                    max={0.95}
                    step={0.01}
                    onChange={(val) =>
                      updateProject((d) => {
                        d.visual.score.backplate.opacity = val;
                      })
                    }
                  />
                  <SliderRow
                    label={t('Backplate corner radius')}
                    value={v.score.backplate.cornerRadiusPx}
                    min={0}
                    max={32}
                    step={1}
                    suffix=" px"
                    onChange={(val) =>
                      updateProject((d) => {
                        d.visual.score.backplate.cornerRadiusPx = val;
                      })
                    }
                  />
                  <SliderRow
                    label={t(v.score.backplate.style === 'liquid-glass' ? 'Additional backplate blur' : 'Backplate blur')}
                    value={v.score.backplate.blurPx}
                    min={0}
                    max={24}
                    step={1}
                    suffix=" px"
                    onChange={(val) =>
                      updateProject((d) => {
                        d.visual.score.backplate.blurPx = val;
                      })
                    }
                  />
                </>
              )}
            </Section>
          </>
        )}

        {activeTab === 'waterfall' && (
          <>
            <Section title={t('Note geometry & glow')} onReset={() => updateProject((d) => resetNoteAppearance(d.visual))}>
              <ChoiceRow
                label={t('Note style')}
                value={v.waterfall.noteStyle}
                options={WATERFALL_NOTE_STYLES}
                labels={{
                  flat: 'Flat', glossy: 'Glossy 3D', neon: 'Neon', outline: 'Outline',
                  opal: 'Opal glass', acrylic: 'Acrylic', 'liquid-glass': 'Liquid glass',
                  'glass-capsule': 'Glass capsule', crystal: 'Faceted crystal',
                }}
                onChange={(noteStyle) => updateProject((d) => { d.visual.waterfall.noteStyle = noteStyle; })}
              />
              <ToggleRow
                label={t('Darken black-key notes')}
                checked={v.waterfall.darkenBlackKeyNotes}
                onChange={(checked) => updateProject((d) => { d.visual.waterfall.darkenBlackKeyNotes = checked; })}
              />
              {v.waterfall.darkenBlackKeyNotes && (
                <SliderRow
                  label={t('Black-key darkening')}
                  value={Math.round(v.waterfall.blackKeyDarkenAmount * 100)}
                  min={5}
                  max={85}
                  step={1}
                  suffix="%"
                  onChange={(val) =>
                    updateProject((d) => {
                      d.visual.waterfall.blackKeyDarkenAmount = val / 100;
                    })
                  }
                />
              )}
              <ToggleRow label={t('Measure lines')} checked={v.layout.waterfall.measureLines}
                onChange={(val) => updateProject((d) => { d.visual.layout.waterfall.measureLines = val; })} />
              <ToggleRow label={t('Key group lines')} checked={v.layout.waterfall.keyGroupLines}
                onChange={(val) => updateProject((d) => { d.visual.layout.waterfall.keyGroupLines = val; })} />
              <SliderRow
                label={t('Fall speed')}
                value={v.waterfall.speedPxPerSecond}
                min={120}
                max={720}
                step={1}
                suffix=" px/s"
                onChange={(val) =>
                  updateProject((d) => {
                    d.visual.waterfall.speedPxPerSecond = val;
                  })
                }
              />
              <SliderRow
                label={t('Note gap')}
                value={v.waterfall.noteGapPx}
                min={0}
                max={8}
                step={0.5}
                suffix=" px"
                onChange={(val) =>
                  updateProject((d) => {
                    d.visual.waterfall.noteGapPx = val;
                  })
                }
              />
              <SliderRow
                label={t('Corner radius')}
                value={v.waterfall.noteCornerRadiusPx}
                min={0}
                max={12}
                step={0.5}
                suffix=" px"
                onChange={(val) =>
                  updateProject((d) => {
                    d.visual.waterfall.noteCornerRadiusPx = val;
                  })
                }
              />
              <SliderRow
                label={t('Note opacity')}
                value={v.waterfall.noteOpacity}
                min={0.2}
                max={1}
                step={0.02}
                onChange={(val) =>
                  updateProject((d) => {
                    d.visual.waterfall.noteOpacity = val;
                  })
                }
              />
              <SliderRow
                label={t('Emissive glow')}
                value={v.waterfall.emissiveIntensity}
                min={0}
                max={2}
                step={0.05}
                onChange={(val) =>
                  updateProject((d) => {
                    d.visual.waterfall.emissiveIntensity = val;
                  })
                }
              />
              <details className="space-y-2.5">
                <summary className="cursor-pointer text-xs text-[#A9BAD4]">{t('Advanced glow')}</summary>
                <ToggleRow
                  label={t('Velocity-responsive glow')}
                  checked={v.waterfall.velocityResponsive}
                  onChange={(val) =>
                    updateProject((d) => {
                      d.visual.waterfall.velocityResponsive = val;
                    })
                  }
                />
                {v.waterfall.velocityResponsive && (
                  <SliderRow
                    label={t('Velocity response')}
                    value={Math.round(v.waterfall.velocityResponseAmount * 100)}
                    min={10}
                    max={200}
                    step={1}
                    suffix="%"
                    onChange={(val) =>
                      updateProject((d) => {
                        d.visual.waterfall.velocityResponseAmount = val / 100;
                      })
                    }
                  />
                )}
                <SliderRow
                  label={t('Held-note brightness')}
                  value={v.waterfall.heldNoteHighlightIntensity}
                  min={0}
                  max={2.5}
                  step={0.05}
                  onChange={(val) =>
                    updateProject((d) => {
                      d.visual.waterfall.heldNoteHighlightIntensity = val;
                    })
                  }
                />
                <SliderRow
                  label={t('Release decay')}
                  value={v.waterfall.releaseDecaySeconds}
                  min={0.02}
                  max={0.6}
                  step={0.02}
                  suffix=" s"
                  onChange={(val) =>
                    updateProject((d) => {
                      d.visual.waterfall.releaseDecaySeconds = val;
                    })
                  }
                />
              </details>
            </Section>

            <Section title={t('Stage color')}>
              <ChoiceRow
                label={t('Color mode')}
                value={v.waterfall.stageColor.mode}
                options={STAGE_COLOR_MODES}
                labels={{ tracks: 'By track', 'stage-gradient': 'Stage gradient' }}
                onChange={(mode) =>
                  updateProject((d) => {
                    d.visual.waterfall.stageColor.mode = mode;
                  })
                }
              />
              {v.waterfall.stageColor.mode === 'stage-gradient' && (() => {
                const sc = v.waterfall.stageColor;
                const activeStops = resolveStageGradientStops(sc);
                return (
                  <div className="space-y-2.5 pt-0.5">
                    <ChoiceRow
                      label={t('Gradient preset')}
                      value={sc.preset}
                      options={STAGE_GRADIENT_PRESETS}
                      labels={STAGE_GRADIENT_PRESET_LABELS}
                      onChange={(preset) =>
                        updateProject((d) => {
                          const target = d.visual.waterfall.stageColor;
                          target.preset = preset;
                          if (preset !== 'custom') {
                            const spec = STAGE_GRADIENT_PALETTES[preset];
                            target.angleDegrees = spec.angleDegrees;
                            target.stops = [...spec.stops];
                          }
                        })
                      }
                    />
                    <div
                      aria-hidden="true"
                      className="h-2.5 rounded border border-[#2B3346]"
                      style={{
                        background: `linear-gradient(to right, ${activeStops.join(', ')})`,
                      }}
                    />
                    <SliderRow
                      label={t('Angle')}
                      value={sc.angleDegrees}
                      min={0}
                      max={360}
                      step={1}
                      suffix="°"
                      onChange={(val) =>
                        updateProject((d) => {
                          d.visual.waterfall.stageColor.angleDegrees = val;
                        })
                      }
                    />
                    <div className="flex items-center gap-1.5">
                      {([
                        [0, 'Horizontal'],
                        [35, 'Diagonal'],
                        [270, 'Vertical'],
                      ] as const).map(([deg, lbl]) => (
                        <button
                          key={deg}
                          type="button"
                          onClick={() =>
                            updateProject((d) => {
                              d.visual.waterfall.stageColor.angleDegrees = deg;
                            })
                          }
                          className={`flex-1 rounded border px-1.5 py-1 text-[11px] transition ${
                            Math.round(sc.angleDegrees) === deg
                              ? 'border-[#5BC0EB]/60 bg-[#1B2A3E] text-[#D8F2FF]'
                              : 'border-[#252B3B] bg-[#161A25] text-[#9BA4B8] hover:border-[#37415A] hover:text-[#DCE2F0]'
                          }`}
                        >
                          {t(lbl)}
                        </button>
                      ))}
                    </div>
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between text-[11px] text-[#959FB3]">
                        <span>{t('Gradient stops')}</span>
                        {activeStops.length < 4 && (
                          <button
                            type="button"
                            onClick={() =>
                              updateProject((d) => {
                                const target = d.visual.waterfall.stageColor;
                                const base = [...resolveStageGradientStops(target)];
                                const extras = ['#FF6B9D', '#66F0FF', '#FFD166', '#A78BFA'];
                                base.push(extras[base.length % extras.length]!);
                                target.preset = 'custom';
                                target.stops = base;
                              })
                            }
                            className="inline-flex items-center gap-0.5 rounded border border-[#2B3346] bg-[#161A25] px-1.5 py-0.5 text-[10px] text-[#B8C4DA] transition hover:border-[#465371] hover:text-white"
                          >
                            <Plus className="h-3 w-3" />
                            {t('Add stop')}
                          </button>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        {activeStops.map((hex, idx) => (
                          <div
                            key={idx}
                            className="flex items-center gap-1 rounded border border-[#252B3B] bg-[#161A25] px-1.5 py-1"
                          >
                            <TrackColorInput
                              value={hex}
                              title={`${t('Stop')} ${idx + 1}`}
                              onChange={(nextHex) =>
                                updateProject((d) => {
                                  const target = d.visual.waterfall.stageColor;
                                  const next = [...resolveStageGradientStops(target)];
                                  next[idx] = nextHex;
                                  target.preset = 'custom';
                                  target.stops = next;
                                })
                              }
                            />
                            {activeStops.length > 2 && (
                              <button
                                type="button"
                                title={t('Remove stop')}
                                onClick={() =>
                                  updateProject((d) => {
                                    const target = d.visual.waterfall.stageColor;
                                    const next = [...resolveStageGradientStops(target)];
                                    next.splice(idx, 1);
                                    target.preset = 'custom';
                                    target.stops = next;
                                  })
                                }
                                className="rounded p-0.5 text-[#7C869E] transition hover:text-rose-300"
                              >
                                <X className="h-3 w-3" />
                              </button>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>
                );
              })()}
            </Section>

            <Section title={t('Tracks & staves')}>
              {timeline && (
                <ToggleRow
                  label={t('Split staves by voice')}
                  checked={project.splitVoices}
                  onChange={setSplitVoices}
                />
              )}
              {v.waterfall.stageColor.mode === 'stage-gradient' && tracks.length > 0 && (
                <p className="text-[11px] leading-relaxed text-[#7E89A1]">
                  {t('Stage gradient controls note and effect colors across the stage.')}
                </p>
              )}
              {tracks.length === 0 ? (
                <p className="text-xs text-[#737C90]">{t('Import a score to configure staves.')}</p>
              ) : (
                <div className="space-y-2">
                  {tracks.map((tr) => {
                    const isStageGradient = v.waterfall.stageColor.mode === 'stage-gradient';
                    const effectiveGradient = resolveTrackNoteGradient(tr, v.waterfall.noteGradient);
                    const trackGradientColors = getNoteGradientColors(effectiveGradient);
                    const trackLabel = formatTrackName(tr, sourceTracks);
                    const voiceLabel = tr.voice === undefined ? null : t('Voice {voice}', { voice: tr.voice });
                    const voiceSuffix = voiceLabel ? ` — ${voiceLabel}` : '';
                    const hasVoiceBadge = Boolean(voiceLabel && trackLabel.endsWith(voiceSuffix));
                    const trackPrefix = hasVoiceBadge ? trackLabel.slice(0, -voiceSuffix.length) : trackLabel;
                    return (
                      <div
                        key={tr.id}
                        className="space-y-2 rounded-md border border-[#202636] bg-[#161A25] px-2.5 py-2 text-xs"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div title={trackLabel} className="flex min-w-0 items-center gap-1.5">
                            <span className="truncate text-[#DCE2F0]">{trackPrefix}</span>
                            {hasVoiceBadge && (
                              <span className="shrink-0 rounded bg-[#22293B] px-1.5 py-0.5 text-[10px] font-medium text-[#9ECDF2]">
                                {voiceLabel}
                              </span>
                            )}
                          </div>
                          <div className="flex items-center gap-1.5">
                            {!isStageGradient && (
                              <TrackColorInput
                                value={tr.colorHex}
                                onChange={(hex) => setTrackColor(tr.id, hex)}
                                title={t('Track note color')}
                              />
                            )}
                            <button
                              type="button"
                              onClick={() => toggleTrackVisible(tr.id)}
                              title={t('Toggle waterfall visibility (does not mute audio)')}
                              className={`rounded p-1 transition ${
                                tr.visible ? 'text-[#5BC0EB]' : 'text-[#596175]'
                              }`}
                            >
                              {tr.visible ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
                            </button>
                            <button
                              type="button"
                              onClick={() => toggleTrackMuted(tr.id)}
                              title={t('Mute audio track')}
                              className={`rounded p-1 transition ${
                                tr.muted ? 'text-rose-400' : 'text-[#9BA4B8]'
                              }`}
                            >
                              {tr.muted ? <VolumeX className="h-3.5 w-3.5" /> : <Volume2 className="h-3.5 w-3.5" />}
                            </button>
                          </div>
                        </div>
                        {!isStageGradient && (
                          <>
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-[11px] text-[#959FB3]">{t('Gradient')}</span>
                              <select
                                aria-label={`${trackLabel} — ${t('Gradient')}`}
                                value={effectiveGradient.style}
                                onChange={(e) =>
                                  setTrackNoteGradientStyle(
                                    tr.id,
                                    WATERFALL_NOTE_GRADIENT_STYLES[e.currentTarget.selectedIndex]!,
                                  )
                                }
                                className="studio-select"
                              >
                                {WATERFALL_NOTE_GRADIENT_STYLES.map((option) => (
                                  <option key={option} value={option}>
                                    {t(NOTE_GRADIENT_LABELS[option])}
                                  </option>
                                ))}
                              </select>
                            </div>
                            {effectiveGradient.style === 'custom' && (
                              <div className="flex items-center justify-between gap-2 pt-0.5 text-[11px] text-[#959FB3]">
                                <label className="flex items-center gap-1.5">
                                  <span>{t('Top')}</span>
                                  <TrackColorInput
                                    value={effectiveGradient.topColorHex}
                                    title={t('Gradient top color')}
                                    onChange={(hex) => setTrackNoteGradientColor(tr.id, 'top', hex)}
                                  />
                                </label>
                                <label className="flex items-center gap-1.5">
                                  <span>{t('Bottom')}</span>
                                  <TrackColorInput
                                    value={effectiveGradient.bottomColorHex}
                                    title={t('Gradient bottom color')}
                                    onChange={(hex) => setTrackNoteGradientColor(tr.id, 'bottom', hex)}
                                  />
                                </label>
                              </div>
                            )}
                            {trackGradientColors && (
                              <div
                                aria-hidden="true"
                                className="h-2 rounded border border-[#2B3346]"
                                style={{
                                  background: `linear-gradient(to right, ${trackGradientColors.topColorHex}, ${trackGradientColors.bottomColorHex})`,
                                }}
                              />
                            )}
                          </>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </Section>

            <Section title={t('Keyboard appearance')} onReset={() => updateProject((d) => resetKeyboardAppearance(d.visual))}>
              <label className="flex items-center justify-between gap-2 text-xs">
                <span className="text-[#959FB3]">{t('Key range')}</span>
                <select
                  value={`${v.waterfall.keyboard.minMidiPitch}-${v.waterfall.keyboard.maxMidiPitch}`}
                  onChange={(e) => {
                    const [lo, hi] = e.target.value.split('-').map(Number);
                    if (lo && hi) {
                      updateProject((d) => {
                        d.visual.waterfall.keyboard.minMidiPitch = lo;
                        d.visual.waterfall.keyboard.maxMidiPitch = hi;
                      });
                    }
                  }}
                  className="studio-select"
                >
                  <option value="21-108">{t('88 keys (A0–C8)')}</option>
                  <option value="28-103">{t('76 keys (E1–G7)')}</option>
                  <option value="36-96">{t('61 keys (C2–C7)')}</option>
                </select>
              </label>
              <ColorRow
                label={t('White key color')}
                value={v.waterfall.keyboard.whiteKeyColorHex}
                onChange={(hex) =>
                  updateProject((d) => {
                    d.visual.waterfall.keyboard.whiteKeyColorHex = hex;
                  })
                }
              />
              <ColorRow
                label={t('Black key color')}
                value={v.waterfall.keyboard.blackKeyColorHex}
                onChange={(hex) =>
                  updateProject((d) => {
                    d.visual.waterfall.keyboard.blackKeyColorHex = hex;
                  })
                }
              />
              <SliderRow
                label={t('Keyboard opacity')}
                value={v.waterfall.keyboard.opacity}
                min={0}
                max={1}
                step={0.02}
                onChange={(val) =>
                  updateProject((d) => {
                    d.visual.waterfall.keyboard.opacity = val;
                  })
                }
              />
              <SliderRow
                label={t('Active key glow')}
                value={v.waterfall.keyboard.activeKeyIntensity}
                min={0}
                max={2.5}
                step={0.05}
                onChange={(val) =>
                  updateProject((d) => {
                    d.visual.waterfall.keyboard.activeKeyIntensity = val;
                  })
                }
              />
              <ToggleRow
                label={t('Sustain pedal bar')}
                checked={v.waterfall.keyboard.pedalIndicatorEnabled}
                onChange={(val) =>
                  updateProject((d) => {
                    d.visual.waterfall.keyboard.pedalIndicatorEnabled = val;
                  })
                }
              />
            </Section>
            <Section title={t('Beam settings')} onReset={() => updateProject(({ visual }) => {
              const { contactStyle, contactIntensity, bandStyle, bandIntensity, bandHeightPx } = visual.waterfall.hitLine;
              visual.waterfall.hitLine = { ...createDefaultVisualPreset().waterfall.hitLine,
                contactStyle, contactIntensity, bandStyle, bandIntensity, bandHeightPx };
            })}>
              <ToggleRow
                label={t('Hit line beam')}
                checked={v.waterfall.hitLine.enabled}
                onChange={(val) =>
                  updateProject((d) => {
                    d.visual.waterfall.hitLine.enabled = val;
                  })
                }
              />
              {v.waterfall.hitLine.enabled && (
                <>
                  <ChoiceRow
                    label={t('Beam style')}
                    value={v.waterfall.hitLine.beamStyle}
                    options={HIT_LINE_BEAM_STYLES}
                    labels={{ steady: 'Steady beam', floating: 'Floating wave', filament: 'Filament' }}
                    onChange={(style) => updateProject((d) => { d.visual.waterfall.hitLine.beamStyle = style; })}
                  />
                  <ColorRow
                    label={t('Hit line color')}
                    value={v.waterfall.hitLine.colorHex}
                    onChange={(hex) =>
                      updateProject((d) => {
                        d.visual.waterfall.hitLine.colorHex = hex;
                      })
                    }
                  />
                  <SliderRow
                    label={t('Beam intensity')}
                    value={v.waterfall.hitLine.glowIntensity}
                    min={0.1}
                    max={2.5}
                    step={0.05}
                    onChange={(val) =>
                      updateProject((d) => {
                        d.visual.waterfall.hitLine.glowIntensity = val;
                      })
                    }
                  />
                  {v.waterfall.hitLine.beamStyle !== 'steady' && (
                    <>
                      <SliderRow
                        label={t('Beam animation speed')}
                        value={v.waterfall.hitLine.beamSpeed}
                        min={0}
                        max={3}
                        step={0.05}
                        suffix="×"
                        onChange={(val) => updateProject((d) => { d.visual.waterfall.hitLine.beamSpeed = val; })}
                      />
                      <SliderRow
                        label={t('Beam halo spread')}
                        value={v.waterfall.hitLine.beamLiftPx}
                        min={0}
                        max={48}
                        step={1}
                        suffix=" px"
                        onChange={(val) => updateProject((d) => { d.visual.waterfall.hitLine.beamLiftPx = val; })}
                      />
                    </>
                  )}
                </>
              )}
            </Section>

            <Section title={t('Note contact effects')} onReset={() => updateProject(({ visual }) => {
              const { contactStyle, contactIntensity, bandStyle, bandIntensity, bandHeightPx } = createDefaultVisualPreset().waterfall.hitLine;
              Object.assign(visual.waterfall.hitLine, { contactStyle, contactIntensity, bandStyle, bandIntensity, bandHeightPx });
            })}>
              <ChoiceRow
                label={t('Contact response')}
                value={v.waterfall.hitLine.contactStyle}
                options={CONTACT_STYLES}
                labels={{
                  soft: 'Soft flare', pulse: 'Expanding pulse', shockwave: 'Shockwave',
                  current: 'Contact current', off: 'Off',
                }}
                onChange={(style) => updateProject((d) => { d.visual.waterfall.hitLine.contactStyle = style; })}
              />
              {v.waterfall.hitLine.contactStyle !== 'off' && (
                <SliderRow
                  label={t('Contact strength')}
                  value={v.waterfall.hitLine.contactIntensity}
                  min={0}
                  max={3}
                  step={0.05}
                  onChange={(val) => updateProject((d) => { d.visual.waterfall.hitLine.contactIntensity = val; })}
                />
              )}
              <ChoiceRow
                label={t('Light band')}
                value={v.waterfall.hitLine.bandStyle}
                options={LIGHT_BAND_STYLES}
                labels={{ glow: 'Glow', aurora: 'Aurora', laser: 'Laser', streamline: 'Streamlines', off: 'Off' }}
                onChange={(style) => updateProject((d) => { d.visual.waterfall.hitLine.bandStyle = style; })}
              />
              {v.waterfall.hitLine.bandStyle !== 'off' && (
                <>
                  <SliderRow
                    label={t('Light band strength')}
                    value={v.waterfall.hitLine.bandIntensity}
                    min={0}
                    max={3}
                    step={0.05}
                    onChange={(val) => updateProject((d) => { d.visual.waterfall.hitLine.bandIntensity = val; })}
                  />
                  <SliderRow
                    label={t('Light band height')}
                    value={v.waterfall.hitLine.bandHeightPx}
                    min={20}
                    max={360}
                    step={1}
                    suffix=" px"
                    onChange={(val) => updateProject((d) => { d.visual.waterfall.hitLine.bandHeightPx = val; })}
                  />
                </>
              )}
            </Section>

            <Section title={t('Lead-in & outro')}>
              <ToggleRow
                label={t('Auto lead-in (from top)')}
                checked={project.timing.autoLeadIn}
                onChange={(val) => {
                  updateProject((d) => {
                    d.timing.autoLeadIn = val;
                    if (!val) {
                      d.timing.leadInSeconds = Math.min(
                        10,
                        Math.max(0, Math.round((timing.leadInMicros / 1_000_000) * 10) / 10),
                      );
                    }
                  });
                  void resyncLiveAudio();
                }}
              />
              {project.timing.autoLeadIn ? (
                <div className="flex items-center justify-between text-xs">
                  <span className="text-[#959FB3]">{t('Lead-in (from top)')}</span>
                  <span className="font-mono text-[#7ADAF5]">
                    {(timing.leadInMicros / 1_000_000).toFixed(2)} s
                  </span>
                </div>
              ) : (
                <SliderRow
                  label={t('Lead-in time')}
                  value={project.timing.leadInSeconds}
                  min={0}
                  max={10}
                  step={0.1}
                  suffix=" s"
                  onChange={(val) => {
                    updateProject((d) => {
                      d.timing.leadInSeconds = val;
                    });
                    void resyncLiveAudio();
                  }}
                />
              )}
              <SliderRow
                label={t('Outro tail')}
                value={project.timing.tailSeconds}
                min={0}
                max={10}
                step={0.1}
                suffix=" s"
                onChange={(val) => {
                  updateProject((d) => {
                    d.timing.tailSeconds = val;
                  });
                }}
              />
              {timeline && (
                <p className="text-[11px] leading-relaxed text-[#6E778B] tabular-nums">
                  {t('Score {score}s + lead-in {lead}s + tail {tail}s = {total}s total', {
                    score: (timeline.durationMicros / 1_000_000).toFixed(1),
                    lead: (timing.leadInMicros / 1_000_000).toFixed(2),
                    tail: (timing.tailMicros / 1_000_000).toFixed(1),
                    total: (timing.totalDurationMicros / 1_000_000).toFixed(2),
                  })}
                </p>
              )}
            </Section>
          </>
        )}

        {activeTab === 'fx' && (
          <>
            <Section title={t('Deterministic particles')} onReset={() => updateProject((d) => { d.visual.particles = createDefaultVisualPreset().particles; })}>
              <ToggleRow
                label={t('Enable particles')}
                checked={v.particles.enabled}
                onChange={(val) =>
                  updateProject((d) => {
                    d.visual.particles.enabled = val;
                  })
                }
              />
              <ChoiceRow
                label={t('Particle style')}
                value={v.particles.style}
                options={PARTICLE_STYLES}
                labels={{
                  mixed: 'Mixed', spark: 'Sparks', bokeh: 'Bokeh', glint: 'Glints',
                  mist: 'Mist', comet: 'Comets', ribbon: 'Ribbons', cinder: 'Cinders', firefly: 'Fireflies',
                  stardust: 'Fluid stardust', 'star-veil': 'Star veil',
                }}
                onChange={(style) => updateProject((d) => { d.visual.particles.style = style; })}
              />
              {!usesStardustEmitters(v.particles.style) && (
                <ChoiceRow
                  label={t('Particle overlay')}
                  value={v.particles.overlayStyle ?? 'off'}
                  options={OVERLAY_STYLES}
                  labels={{ off: 'Off', spark: 'Sparks', glint: 'Glints', mist: 'Mist', firefly: 'Fireflies' }}
                  onChange={(style) => updateProject((d) => { d.visual.particles.overlayStyle = style; })}
                />
              )}
              {(usesStardustEmitters(v.particles.style) || v.particles.style === 'ribbon') && (
                <>
                  <SliderRow
                    label={t('Turbulence')}
                    value={v.particles.turbulence ?? 1}
                    min={0}
                    max={2.5}
                    step={0.05}
                    onChange={(val) =>
                      updateProject((d) => {
                        d.visual.particles.turbulence = val;
                      })
                    }
                  />
                  <SliderRow
                    label={t('Swirl scale')}
                    value={v.particles.swirlScale ?? 1}
                    min={0.4}
                    max={2.5}
                    step={0.05}
                    onChange={(val) =>
                      updateProject((d) => {
                        d.visual.particles.swirlScale = val;
                      })
                    }
                  />
                </>
              )}
              <SliderRow
                label={t('Held-note stream')}
                value={v.particles.streamStrength}
                min={0}
                max={2}
                step={0.05}
                onChange={(val) => updateProject((d) => { d.visual.particles.streamStrength = val; })}
              />
              <SliderRow
                label={t('Particles per key strike')}
                value={v.particles.particlesPerTrigger}
                min={1}
                max={32}
                step={1}
                onChange={(val) =>
                  updateProject((d) => {
                    d.visual.particles.particlesPerTrigger = val;
                  })
                }
              />
              <ToggleRow
                label={t('Velocity-responsive emission')}
                checked={v.particles.velocityResponsive}
                onChange={(val) =>
                  updateProject((d) => {
                    d.visual.particles.velocityResponsive = val;
                  })
                }
              />
              <SliderRow
                label={t('Particle size')}
                value={v.particles.size[1]}
                min={2}
                max={14}
                step={0.5}
                suffix=" px"
                onChange={(val) =>
                  updateProject((d) => {
                    d.visual.particles.size = [Math.max(1, val * 0.4), val];
                  })
                }
              />
              <SliderRow
                label={t('Initial speed')}
                value={v.particles.speed[1]}
                min={40}
                max={400}
                step={1}
                suffix=" px/s"
                onChange={(val) =>
                  updateProject((d) => {
                    d.visual.particles.speed = [Math.max(15, val * 0.3), val];
                  })
                }
              />
              <SliderRow
                label={t('Gravity (+down / -float)')}
                value={v.particles.gravity}
                min={-240}
                max={320}
                step={1}
                onChange={(val) =>
                  updateProject((d) => {
                    d.visual.particles.gravity = val;
                  })
                }
              />
              <SliderRow
                label={t('Damping')}
                value={v.particles.damping}
                min={0}
                max={6}
                step={0.2}
                onChange={(val) =>
                  updateProject((d) => {
                    d.visual.particles.damping = val;
                  })
                }
              />
              <ColorRow
                label={t('Particle accent A')}
                value={v.particles.palette[0] ?? '#7ADAF5'}
                onChange={(hex) =>
                  updateProject((d) => {
                    d.visual.particles.palette[0] = hex;
                  })
                }
              />
              <ColorRow
                label={t('Particle accent B')}
                value={v.particles.palette[1] ?? '#B9A5FF'}
                onChange={(hex) =>
                  updateProject((d) => {
                    d.visual.particles.palette[1] = hex;
                  })
                }
              />
            </Section>

            <Section title={t('HDR Bloom')} onReset={() => updateProject((d) => { d.visual.bloom = createDefaultVisualPreset().bloom; })}>
              <ToggleRow
                label={t('Enable HDR Bloom')}
                checked={v.bloom.enabled}
                onChange={(val) =>
                  updateProject((d) => {
                    d.visual.bloom.enabled = val;
                  })
                }
              />
              <SliderRow
                label={t('Threshold')}
                value={v.bloom.threshold}
                min={0.1}
                max={2}
                step={0.05}
                onChange={(val) =>
                  updateProject((d) => {
                    d.visual.bloom.threshold = val;
                  })
                }
              />
              <SliderRow
                label={t('Intensity')}
                value={v.bloom.intensity}
                min={0}
                max={2}
                step={0.05}
                onChange={(val) =>
                  updateProject((d) => {
                    d.visual.bloom.intensity = val;
                  })
                }
              />
              <SliderRow
                label={t('Radius')}
                value={v.bloom.radiusPx}
                min={2}
                max={48}
                step={1}
                suffix=" px"
                onChange={(val) =>
                  updateProject((d) => {
                    d.visual.bloom.radiusPx = val;
                  })
                }
              />
            </Section>
          </>
        )}

        {activeTab === 'audio' && (
          <>
            <Section title={t('Audio source')}>
              <div className="grid grid-cols-3 gap-1 rounded-md bg-[#0B0D12] p-1 text-xs">
                {(['synth', 'external', 'silent'] as const).map((src) => (
                  <button
                    key={src}
                    type="button"
                    onClick={() => {
                      updateProject((d) => {
                        d.audio.source = src;
                      });
                      void resyncLiveAudio();
                    }}
                    className={`rounded py-1 capitalize transition ${
                      project.audio.source === src
                        ? 'bg-[#252D40] font-medium text-[#ECEFF7]'
                        : 'text-[#7F889C]'
                    }`}
                  >
                    {t(src)}
                  </button>
                ))}
              </div>

              <SliderRow
                label={t('Master volume')}
                value={project.audio.volume}
                min={0}
                max={1.5}
                step={0.02}
                onChange={(val) => {
                  sharedAudioEngine.setVolumeAndMute(val, project.audio.muted);
                  updateProject((d) => {
                    d.audio.volume = val;
                  });
                }}
              />
              <ToggleRow
                label={t('Mute master audio')}
                checked={project.audio.muted}
                onChange={(val) => {
                  sharedAudioEngine.setVolumeAndMute(project.audio.volume, val);
                  updateProject((d) => {
                    d.audio.muted = val;
                  });
                }}
              />
            </Section>

            <Section title={t('SpessaSynth SoundFont (SF2/SF3)')}>
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="truncate text-[#8B94A8]" title={soundFontName ?? ''}>
                  {soundFontName ?? t('No SoundFont loaded')}
                </span>
                <div className="flex shrink-0 items-center gap-1.5">
                  {soundFontName && (
                    <button
                      type="button"
                      onClick={clearSoundFont}
                      className="rounded border border-[#2B3346] bg-[#141824] px-2 py-1 text-xs text-[#9BA4B8] hover:bg-[#1E2436] hover:text-[#ECEFF7]"
                    >
                      {t('Clear')}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={async () => {
                      const file = await window.fermata.openFile('soundfont');
                      if (file) loadSoundFontBytes(new Uint8Array(file.bytes), file.fileName, file.filePath);
                    }}
                    className="rounded border border-[#2B3346] bg-[#181C27] px-2.5 py-1 text-xs text-[#ECEFF7] hover:bg-[#222838]"
                  >
                    {t('Load SoundFont')}
                  </button>
                </div>
              </div>
              {project.audio.source === 'synth' && !soundFontBuffer && (
                <p className="text-[11px] leading-relaxed text-amber-400/90">
                  {t('Load a local .sf2 or .sf3 SoundFont to play or export synthesized piano audio.')}
                </p>
              )}
            </Section>

            <Section title={t('Recording alignment')}>
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="truncate text-[#8B94A8]" title={externalAudioName ?? ''}>
                  {externalAudioName ?? t('No external audio loaded')}
                </span>
                <button
                  type="button"
                  onClick={async () => {
                    const file = await window.fermata.openFile('audio');
                    if (file)
                      await loadExternalAudioBytes(
                        new Uint8Array(file.bytes),
                        file.fileName,
                        file.filePath,
                      );
                  }}
                  className="shrink-0 rounded border border-[#2B3346] bg-[#181C27] px-2.5 py-1 text-xs text-[#ECEFF7] hover:bg-[#222838]"
                >
                  {t('Import audio')}
                </button>
              </div>
              <SliderRow
                label={t('Audio offset')}
                value={project.audio.audioOffsetMs}
                min={-2000}
                max={2000}
                step={1}
                suffix=" ms"
                onChange={(val) => {
                  updateProject((d) => {
                    d.audio.audioOffsetMs = val;
                  });
                  if (project.audio.source === 'external') {
                    void resyncLiveAudio();
                  }
                }}
              />
            </Section>
          </>
        )}

        {activeTab === 'export' && (
          <>
            <Section title={t('Format & resolution')}>
              <div className="grid grid-cols-2 gap-1.5 text-xs">
                <button
                  type="button"
                  onClick={() => setAspectRatioPreset('16:9', '1080p')}
                  className={`rounded border py-1.5 transition ${
                    !isPortrait && project.export.width === 1920
                      ? 'border-[#5BC0EB] bg-[#5BC0EB]/10 text-[#ECEFF7]'
                      : 'border-[#252B3B] bg-[#161A25] text-[#959FB3]'
                  }`}
                >
                  16:9 1080p
                </button>
                <button
                  type="button"
                  onClick={() => setAspectRatioPreset('16:9', '1440p')}
                  className={`rounded border py-1.5 transition ${
                    !isPortrait && project.export.width === 2560
                      ? 'border-[#5BC0EB] bg-[#5BC0EB]/10 text-[#ECEFF7]'
                      : 'border-[#252B3B] bg-[#161A25] text-[#959FB3]'
                  }`}
                >
                  16:9 1440p
                </button>
                <button
                  type="button"
                  onClick={() => setAspectRatioPreset('16:9', '4K')}
                  className={`rounded border py-1.5 transition ${
                    !isPortrait && project.export.width === 3840
                      ? 'border-[#5BC0EB] bg-[#5BC0EB]/10 text-[#ECEFF7]'
                      : 'border-[#252B3B] bg-[#161A25] text-[#959FB3]'
                  }`}
                >
                  16:9 4K
                </button>
                <button
                  type="button"
                  onClick={() => setAspectRatioPreset('9:16', '1080p')}
                  className={`rounded border py-1.5 transition ${
                    isPortrait && project.export.width === 1080
                      ? 'border-[#5BC0EB] bg-[#5BC0EB]/10 text-[#ECEFF7]'
                      : 'border-[#252B3B] bg-[#161A25] text-[#959FB3]'
                  }`}
                >
                  9:16 1080p
                </button>
                <button
                  type="button"
                  onClick={() => setAspectRatioPreset('9:16', '4K')}
                  className={`col-span-2 rounded border py-1.5 transition ${
                    isPortrait && project.export.width === 2160
                      ? 'border-[#5BC0EB] bg-[#5BC0EB]/10 text-[#ECEFF7]'
                      : 'border-[#252B3B] bg-[#161A25] text-[#959FB3]'
                  }`}
                >
                  9:16 4K (2160×3840)
                </button>
              </div>

              <div className="flex items-center justify-between text-xs">
                <span className="text-[#959FB3]">{t('Frame rate')}</span>
                <div className="flex overflow-hidden rounded border border-[#2B3346] bg-[#0B0D12]">
                  {([30, 60] as const).map((fps) => (
                    <button
                      key={fps}
                      type="button"
                      onClick={() => setFpsPreset(fps)}
                      className={`px-3 py-1 ${
                        rationalToNumber(project.export.fps) === fps
                          ? 'bg-[#252D40] text-[#ECEFF7]'
                          : 'text-[#7F889C]'
                      }`}
                    >
                      {fps} FPS
                    </button>
                  ))}
                </div>
              </div>

              <label className="flex items-center justify-between gap-2 text-xs">
                <span className="text-[#959FB3]">{t('Container')}</span>
                <select
                  value={activeFormat}
                  onChange={(e) => setExportFormat(e.target.value as ExportFormatKey)}
                  className="studio-select"
                >
                  {EXPORT_FORMAT_KEYS.map((key) => {
                    const unavailable = codecMatrix[key]?.supported === false;
                    return (
                      <option key={key} value={key} disabled={unavailable}>
                        {EXPORT_FORMAT_LABELS[key]}{unavailable ? t(' [Unsupported]') : ''}
                      </option>
                    );
                  })}
                </select>
              </label>

              <SliderRow
                label={t('Video bitrate')}
                value={Math.round(project.export.videoBitrate / 1_000_000)}
                min={VIDEO_BITRATE_RANGE_MBPS.min}
                max={VIDEO_BITRATE_RANGE_MBPS.max}
                step={1}
                suffix=" Mbps"
                onChange={(mbps) =>
                  updateProject((d) => {
                    d.export.videoBitrate = mbps * 1_000_000;
                  })
                }
              />
            </Section>

            <Section title={t('Render & mux')}>
              <div className="flex items-center justify-between text-xs">
                <span className="text-[#8B94A8]">
                  {codecReport
                    ? t('AAC: {encoder} • Smoke: {passed}/{total}', {
                        encoder: codecReport.nativeAacSupported ? t('Native') : 'WASM',
                        passed: codecReport.smokeTests.filter((s) => s.passed).length,
                        total: codecReport.smokeTests.length,
                      })
                    : t('Encoder capability not probed yet')}
                </span>
                <button
                  type="button"
                  onClick={() => void probeCodecs()}
                  className="text-[#5BC0EB] hover:underline"
                >
                  {t('Probe codecs')}
                </button>
              </div>

              {activeCodecSupport && !activeCodecSupport.supported && (
                <p className="rounded bg-amber-950/60 px-2.5 py-1.5 text-xs text-amber-200">
                  {localizeDiagnostic(activeCodecSupport.reason ?? 'Selected codec configuration is unsupported on this GPU.')}
                </p>
              )}

              {missingScene && (
                <p className="text-xs text-amber-200">{t('Select the original scene module in Stage to enable it.')}</p>
              )}
              {!isExporting ? (
                <button
                  type="button"
                  disabled={!timeline || missingScene || activeCodecSupport?.supported === false}
                  onClick={() => void handleStartExport()}
                  className="w-full rounded-md bg-[#5BC0EB] py-2 text-xs font-semibold text-[#0B0D12] transition hover:bg-[#77CCE0] disabled:opacity-40"
                >
                  {t('Export {width}×{height} {container}', {
                    width: project.export.width,
                    height: project.export.height,
                    container: project.export.container.toUpperCase(),
                  })}
                </button>
              ) : (
                <button
                  type="button"
                  onClick={cancelExport}
                  className="w-full rounded-md border border-rose-500/50 bg-rose-500/15 py-2 text-xs font-semibold text-rose-200 transition hover:bg-rose-500/25"
                >
                  {t('Cancel export')}
                </button>
              )}

              {exportProgress && (
                <div className="space-y-1.5 rounded-md border border-[#222838] bg-[#0B0D12] p-2.5 text-xs tabular-nums">
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#1C2230]">
                    <div
                      className="h-full bg-[#5BC0EB] transition-all"
                      style={{
                        width: `${Math.min(
                          100,
                          Math.round((exportProgress.frame / Math.max(1, exportProgress.totalFrames)) * 100),
                        )}%`,
                      }}
                    />
                  </div>
                  <div className="flex justify-between text-[#9BA4B8]">
                    <span>
                      {t('Frame {frame} / {total}', { frame: exportProgress.frame, total: exportProgress.totalFrames })}
                    </span>
                    <span>{exportProgress.currentFps.toFixed(1)} fps</span>
                  </div>
                  <div className="flex justify-between text-[#6F788E]">
                    <span>{t('ETA {seconds}s', { seconds: exportProgress.etaSeconds.toFixed(1) })}</span>
                    <span>{(exportProgress.bytesWritten / (1024 * 1024)).toFixed(2)} MB</span>
                  </div>
                </div>
              )}

              {exportError && (
                <p className="rounded bg-rose-950/60 px-2.5 py-1.5 text-xs text-rose-300">
                  {exportError}
                </p>
              )}

              {lastExportResult && !isExporting && (
                <div className="rounded-md border border-emerald-500/30 bg-emerald-950/30 p-2.5 text-xs text-emerald-200">
                  <div className="font-medium">
                    {t('Export complete ({fps} fps avg)', { fps: lastExportResult.averageFps.toFixed(1) })}
                  </div>
                  <div className="mt-1 truncate text-[11px] text-emerald-300/80" title={lastExportResult.targetPath}>
                    {lastExportResult.targetPath}
                  </div>
                </div>
              )}
            </Section>
          </>
        )}
      </div>
    </aside>
  );
}
