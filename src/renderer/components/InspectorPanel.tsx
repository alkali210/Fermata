import { useEffect, useState, type ReactNode } from 'react';
import {
  Eye,
  EyeOff,
  Film,
  Layers,
  Music2,
  Sparkles,
  Volume2,
  VolumeX,
  Waves,
} from 'lucide-react';
import { buildDefaultExportFileName } from '@core/model/filename';
import { resolveCompositionTiming } from '@core/model/timing';
import { probeExactExportConfig, type ExactExportProbeResult } from '@engines/export/codecProbe';
import { sharedAudioEngine, useProjectStore } from '../store/useProjectStore';

export type InspectorTabId = 'stage' | 'score' | 'waterfall' | 'fx' | 'audio' | 'export';

interface InspectorPanelProps {
  activeTab: InspectorTabId;
  onChangeTab: (tab: InspectorTabId) => void;
}

const TABS: Array<{ id: InspectorTabId; label: string; icon: ReactNode }> = [
  { id: 'stage', label: 'Stage', icon: <Layers className="h-3.5 w-3.5" /> },
  { id: 'score', label: 'Score', icon: <Music2 className="h-3.5 w-3.5" /> },
  { id: 'waterfall', label: 'Notes', icon: <Waves className="h-3.5 w-3.5" /> },
  { id: 'fx', label: 'FX', icon: <Sparkles className="h-3.5 w-3.5" /> },
  { id: 'audio', label: 'Audio', icon: <Volume2 className="h-3.5 w-3.5" /> },
  { id: 'export', label: 'Export', icon: <Film className="h-3.5 w-3.5" /> },
];

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="border-b border-[#1E2433] px-4 py-3.5 last:border-b-0">
      <h3 className="mb-2.5 text-xs font-semibold text-[#D6DCEB]">{title}</h3>
      <div className="space-y-2.5">{children}</div>
    </div>
  );
}

function SliderRow({
  label,
  value,
  min,
  max,
  step,
  suffix = '',
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  suffix?: string;
  onChange: (next: number) => void;
}) {
  return (
    <label className="block space-y-1">
      <div className="flex items-center justify-between text-xs">
        <span className="text-[#959FB3]">{label}</span>
        <span className="font-mono tabular-nums text-[#E2E7F2]">
          {Number.isInteger(step) ? value : value.toFixed(2)}
          {suffix}
        </span>
      </div>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="h-1 w-full cursor-pointer accent-[#5BC0EB]"
      />
    </label>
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
  return (
    <label className="flex items-center justify-between text-xs">
      <span className="text-[#959FB3]">{label}</span>
      <div className="flex items-center gap-2">
        <span className="font-mono text-[11px] text-[#7D879C]">{value}</span>
        <input
          type="color"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          className="h-5 w-7 cursor-pointer rounded border border-[#2B3346] bg-transparent p-0"
        />
      </div>
    </label>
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
  const toggleTrackVisible = useProjectStore((s) => s.toggleTrackVisible);
  const toggleTrackMuted = useProjectStore((s) => s.toggleTrackMuted);
  const setTrackColor = useProjectStore((s) => s.setTrackColor);
  const setAspectRatioPreset = useProjectStore((s) => s.setAspectRatioPreset);
  const setFpsPreset = useProjectStore((s) => s.setFpsPreset);
  const loadSoundFontBytes = useProjectStore((s) => s.loadSoundFontBytes);
  const clearSoundFont = useProjectStore((s) => s.clearSoundFont);
  const loadExternalAudioBytes = useProjectStore((s) => s.loadExternalAudioBytes);
  const loadBackgroundImageBytes = useProjectStore((s) => s.loadBackgroundImageBytes);
  const resyncLiveAudio = useProjectStore((s) => s.resyncLiveAudio);
  const probeCodecs = useProjectStore((s) => s.probeCodecs);
  const startExport = useProjectStore((s) => s.startExport);
  const cancelExport = useProjectStore((s) => s.cancelExport);

  const [videoPickerError, setVideoPickerError] = useState<string | null>(null);
  const [codecMatrix, setCodecMatrix] = useState<
    Record<'mp4:h264' | 'mp4:h265' | 'webm:vp9', ExactExportProbeResult | undefined>
  >({
    'mp4:h264': undefined,
    'mp4:h265': undefined,
    'webm:vp9': undefined,
  });

  const v = project.visual;
  const timing = resolveCompositionTiming(project, timeline);
  const isPortrait = project.export.height > project.export.width;

  useEffect(() => {
    let cancelled = false;
    const baseSettings = {
      width: project.export.width,
      height: project.export.height,
      fps: project.export.fps,
      videoBitrate: project.export.videoBitrate,
      audioBitrate: project.export.audioBitrate,
    };
    void Promise.all([
      probeExactExportConfig({
        ...baseSettings,
        container: 'mp4',
        videoCodec: 'h264',
        audioCodec: 'aac',
      }),
      probeExactExportConfig({
        ...baseSettings,
        container: 'mp4',
        videoCodec: 'h265',
        audioCodec: 'aac',
      }),
      probeExactExportConfig({
        ...baseSettings,
        container: 'webm',
        videoCodec: 'vp9',
        audioCodec: 'opus',
      }),
    ]).then(([h264, h265, vp9]) => {
      if (!cancelled) {
        setCodecMatrix({
          'mp4:h264': h264,
          'mp4:h265': h265,
          'webm:vp9': vp9,
        });
      }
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
  ]);

  const activeCodecKey = `${project.export.container}:${project.export.videoCodec}` as
    | 'mp4:h264'
    | 'mp4:h265'
    | 'webm:vp9';
  const activeCodecSupport = codecMatrix[activeCodecKey];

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
        {TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => onChangeTab(t.id)}
            className={`flex flex-col items-center gap-1 py-2.5 text-[11px] transition ${
              activeTab === t.id
                ? 'border-b-2 border-[#5BC0EB] bg-[#161B26] font-medium text-[#ECEFF7]'
                : 'text-[#7F889C] hover:text-[#C8D0E0]'
            }`}
          >
            {t.icon}
            <span>{t.label}</span>
          </button>
        ))}
      </nav>

      <div className="flex-1 overflow-y-auto">
        {activeTab === 'stage' && (
          <>
            <Section title="Three-zone layout">
              <ToggleRow
                label="Show score zone"
                checked={v.layout.score.visible}
                onChange={(val) =>
                  updateProject((d) => {
                    d.visual.layout.score.visible = val;
                  })
                }
              />
              <ToggleRow
                label="Show waterfall zone"
                checked={v.layout.waterfall.visible}
                onChange={(val) =>
                  updateProject((d) => {
                    d.visual.layout.waterfall.visible = val;
                  })
                }
              />
              <ToggleRow
                label="Show keyboard zone"
                checked={v.layout.keyboard.visible}
                onChange={(val) => {
                  updateProject((d) => {
                    d.visual.layout.keyboard.visible = val;
                  });
                  if (project.timing.autoLeadIn) {
                    void resyncLiveAudio();
                  }
                }}
              />
              <SliderRow
                label="Keyboard height"
                value={v.layout.keyboard.heightRatio}
                min={0.08}
                max={0.28}
                step={0.01}
                onChange={(val) => {
                  updateProject((d) => {
                    d.visual.layout.keyboard.heightRatio = val;
                  });
                  if (project.timing.autoLeadIn) {
                    void resyncLiveAudio();
                  }
                }}
              />
              <SliderRow
                label="Zone gap"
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
                label="Stage padding"
                value={v.layout.paddingPx}
                min={0}
                max={48}
                step={1}
                suffix=" px"
                onChange={(val) => {
                  updateProject((d) => {
                    d.visual.layout.paddingPx = val;
                  });
                  if (project.timing.autoLeadIn) {
                    void resyncLiveAudio();
                  }
                }}
              />
            </Section>

            <Section title="Background">
              <div className="grid grid-cols-5 gap-1 rounded-md bg-[#0B0D12] p-1 text-[11px]">
                {(['solid', 'linear-gradient', 'radial-gradient', 'image', 'video'] as const).map((kind) => (
                  <button
                    key={kind}
                    type="button"
                    aria-pressed={v.background.kind === kind}
                    onClick={() => {
                      if (kind === v.background.kind) return;
                      setVideoPickerError(null);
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
                        } else {
                          d.visual.background = {
                            kind,
                            sourcePath: kind === 'image' ? backgroundImageName ?? '' : '',
                            fit: 'cover',
                            dimOpacity: 0.35,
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
                    {kind === 'linear-gradient'
                      ? 'Linear'
                      : kind === 'radial-gradient'
                        ? 'Radial'
                        : kind}
                  </button>
                ))}
              </div>

              {v.background.kind === 'solid' && (
                <ColorRow
                  label="Background color"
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
                    label="Primary stop"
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
                    label="Secondary stop"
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
                      label="Angle"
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

              {(v.background.kind === 'image' || v.background.kind === 'video') && (
                <>
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-xs text-[#8B94A8]">
                      {v.background.kind === 'image'
                        ? backgroundImageName ?? 'No image selected'
                        : v.background.sourcePath.split(/[/\\]/).pop() || 'No video selected'}
                    </span>
                    <button
                      type="button"
                      onClick={async () => {
                        if (v.background.kind === 'video') {
                          setVideoPickerError(null);
                          try {
                            const filePath = await window.fermata.chooseBackgroundVideo();
                            if (filePath) updateProject((draft) => {
                              if (draft.visual.background.kind === 'video') {
                                draft.visual.background.sourcePath = filePath;
                              }
                            });
                          } catch (err) {
                            setVideoPickerError((err as Error).message);
                          }
                        } else {
                          const file = await window.fermata.openFile('image');
                          if (file) loadBackgroundImageBytes(file.bytes, file.fileName, file.filePath);
                        }
                      }}
                      className="shrink-0 rounded border border-[#2B3346] bg-[#181C27] px-2.5 py-1 text-xs text-[#ECEFF7] hover:bg-[#222838]"
                    >
                      Choose {v.background.kind}
                    </button>
                  </div>
                  {v.background.kind === 'video' && (
                    <p className="text-[11px] text-[#8B94A8]">Loops with the timeline. Video audio is not used.</p>
                  )}
                  {v.background.kind === 'video' && videoPickerError && (
                    <p role="alert" className="text-[11px] text-rose-300">{videoPickerError}</p>
                  )}
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-[#959FB3]">Media fit</span>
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
                          {fit}
                        </button>
                      ))}
                    </div>
                  </div>
                  <SliderRow
                    label="Dim overlay"
                    value={v.background.dimOpacity}
                    min={0}
                    max={0.9}
                    step={0.02}
                    onChange={(val) =>
                      updateProject((d) => {
                        const bg = d.visual.background;
                        if (bg.kind === 'image' || bg.kind === 'video') bg.dimOpacity = val;
                      })
                    }
                  />
                  <SliderRow
                    label="Background blur"
                    value={v.background.blurPx}
                    min={0}
                    max={24}
                    step={1}
                    suffix=" px"
                    onChange={(val) =>
                      updateProject((d) => {
                        const bg = d.visual.background;
                        if (bg.kind === 'image' || bg.kind === 'video') bg.blurPx = val;
                      })
                    }
                  />
                </>
              )}
            </Section>
          </>
        )}

        {activeTab === 'score' && (
          <>
            <Section title="Transparent vector notation">
              <ToggleRow
                label="Dark mode ink invert"
                checked={v.score.inverted}
                onChange={(val) => {
                  updateProject((d) => {
                    d.visual.score.inverted = val;
                  });
                  void rerenderVerovioScore();
                }}
              />
              <ColorRow
                label="Notation ink"
                value={v.score.colorHex}
                onChange={(hex) => {
                  updateProject((d) => {
                    d.visual.score.colorHex = hex;
                  });
                  void rerenderVerovioScore();
                }}
              />
              <SliderRow
                label="Score opacity"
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
              <SliderRow
                label="Zoom scale"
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
              <SliderRow
                label="Vertical position"
                value={v.layout.score.offsetYRatio}
                min={-0.15}
                max={0.6}
                step={0.01}
                onChange={(val) =>
                  updateProject((d) => {
                    d.visual.layout.score.offsetYRatio = val;
                  })
                }
              />
              <SliderRow
                label="Margin"
                value={v.score.marginPx}
                min={0}
                max={48}
                step={2}
                suffix=" px"
                onChange={(val) =>
                  updateProject((d) => {
                    d.visual.score.marginPx = val;
                  })
                }
              />
              {project.score?.format === 'mscz' ? (
                <p className="text-[11px] text-[#8B94A8]">MuseScore scores are broken into systems automatically.</p>
              ) : (
                <ToggleRow
                  label="Preserve encoded system breaks"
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

            <Section title="Synchronized playback & backplate">
              <ToggleRow
                label="Highlight active notes"
                checked={v.score.highlightEnabled}
                onChange={(val) =>
                  updateProject((d) => {
                    d.visual.score.highlightEnabled = val;
                  })
                }
              />
              <ColorRow
                label="Highlight color"
                value={v.score.highlightColorHex}
                onChange={(hex) =>
                  updateProject((d) => {
                    d.visual.score.highlightColorHex = hex;
                  })
                }
              />
              <ToggleRow
                label="Playback cursor line"
                checked={v.score.cursorEnabled}
                onChange={(val) =>
                  updateProject((d) => {
                    d.visual.score.cursorEnabled = val;
                  })
                }
              />
              <ColorRow
                label="Cursor color"
                value={v.score.cursorColorHex}
                onChange={(hex) =>
                  updateProject((d) => {
                    d.visual.score.cursorColorHex = hex;
                  })
                }
              />
              <ToggleRow
                label="Fade on line change"
                checked={v.score.smoothScroll}
                onChange={(val) =>
                  updateProject((d) => {
                    d.visual.score.smoothScroll = val;
                  })
                }
              />
              <ToggleRow
                label="Translucent backplate"
                checked={v.score.backplate.enabled}
                onChange={(val) =>
                  updateProject((d) => {
                    d.visual.score.backplate.enabled = val;
                  })
                }
              />
              {v.score.backplate.enabled && (
                <>
                  <ColorRow
                    label="Backplate tint"
                    value={v.score.backplate.colorHex}
                    onChange={(hex) =>
                      updateProject((d) => {
                        d.visual.score.backplate.colorHex = hex;
                      })
                    }
                  />
                  <SliderRow
                    label="Backplate opacity"
                    value={v.score.backplate.opacity}
                    min={0.05}
                    max={0.95}
                    step={0.02}
                    onChange={(val) =>
                      updateProject((d) => {
                        d.visual.score.backplate.opacity = val;
                      })
                    }
                  />
                  <SliderRow
                    label="Backplate corner radius"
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
                    label="Backplate blur"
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
            <Section title="Tracks & staves">
              {project.tracks.length === 0 ? (
                <p className="text-xs text-[#737C90]">Import a score to configure staves.</p>
              ) : (
                <div className="space-y-2">
                  {project.tracks.map((tr) => (
                    <div
                      key={tr.id}
                      className="flex items-center justify-between rounded-md border border-[#202636] bg-[#161A25] px-2.5 py-1.5 text-xs"
                    >
                      <span className="truncate text-[#DCE2F0]">{tr.name}</span>
                      <div className="flex items-center gap-1.5">
                        <input
                          type="color"
                          value={tr.colorHex}
                          onChange={(e) => setTrackColor(tr.id, e.target.value)}
                          title="Track note color"
                          className="h-5 w-6 cursor-pointer rounded border border-[#2B3346] bg-transparent p-0"
                        />
                        <button
                          type="button"
                          onClick={() => toggleTrackVisible(tr.id)}
                          title="Toggle waterfall visibility (does not mute audio)"
                          className={`rounded p-1 transition ${
                            tr.visible ? 'text-[#5BC0EB]' : 'text-[#596175]'
                          }`}
                        >
                          {tr.visible ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
                        </button>
                        <button
                          type="button"
                          onClick={() => toggleTrackMuted(tr.id)}
                          title="Mute audio track"
                          className={`rounded p-1 transition ${
                            tr.muted ? 'text-rose-400' : 'text-[#9BA4B8]'
                          }`}
                        >
                          {tr.muted ? <VolumeX className="h-3.5 w-3.5" /> : <Volume2 className="h-3.5 w-3.5" />}
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </Section>

            <Section title="Note geometry & glow">
              <div className="flex items-center justify-between text-xs">
                <span className="text-[#959FB3]">Note style</span>
                <div className="flex overflow-hidden rounded border border-[#2B3346] bg-[#0B0D12]">
                  {(
                    [
                      { id: 'flat', label: 'Flat' },
                      { id: 'glossy', label: 'Glossy 3D' },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() =>
                        updateProject((d) => {
                          d.visual.waterfall.noteStyle = opt.id;
                        })
                      }
                      className={`px-2.5 py-1 ${
                        v.waterfall.noteStyle === opt.id
                          ? 'bg-[#252D40] text-[#ECEFF7]'
                          : 'text-[#7F889C]'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>
              <SliderRow
                label="Fall speed"
                value={v.waterfall.speedPxPerSecond}
                min={120}
                max={720}
                step={10}
                suffix=" px/s"
                onChange={(val) => {
                  updateProject((d) => {
                    d.visual.waterfall.speedPxPerSecond = val;
                  });
                  if (project.timing.autoLeadIn) {
                    void resyncLiveAudio();
                  }
                }}
              />
              <SliderRow
                label="Note gap"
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
                label="Corner radius"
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
                label="Note opacity"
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
              <ToggleRow
                label="Vertical gradient fill"
                checked={v.waterfall.noteGradientEnabled}
                onChange={(val) =>
                  updateProject((d) => {
                    d.visual.waterfall.noteGradientEnabled = val;
                  })
                }
              />
              <SliderRow
                label="Emissive glow"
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
              <ToggleRow
                label="Velocity-responsive glow"
                checked={v.waterfall.velocityResponsive}
                onChange={(val) =>
                  updateProject((d) => {
                    d.visual.waterfall.velocityResponsive = val;
                  })
                }
              />
              <SliderRow
                label="Strike pulse"
                value={v.waterfall.hitPulseIntensity}
                min={0}
                max={2.5}
                step={0.05}
                onChange={(val) =>
                  updateProject((d) => {
                    d.visual.waterfall.hitPulseIntensity = val;
                  })
                }
              />
              <SliderRow
                label="Release decay"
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
            </Section>

            <Section title="Keyboard & hit line">
              <div className="flex items-center justify-between text-xs">
                <span className="text-[#959FB3]">Key range</span>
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
                  className="rounded border border-[#2B3346] bg-[#181C27] px-2 py-1 text-xs text-[#E2E7F2]"
                >
                  <option value="21-108">88 keys (A0–C8)</option>
                  <option value="28-103">76 keys (E1–G7)</option>
                  <option value="36-96">61 keys (C2–C7)</option>
                </select>
              </div>
              <ColorRow
                label="White key color"
                value={v.waterfall.keyboard.whiteKeyColorHex}
                onChange={(hex) =>
                  updateProject((d) => {
                    d.visual.waterfall.keyboard.whiteKeyColorHex = hex;
                  })
                }
              />
              <ColorRow
                label="Black key color"
                value={v.waterfall.keyboard.blackKeyColorHex}
                onChange={(hex) =>
                  updateProject((d) => {
                    d.visual.waterfall.keyboard.blackKeyColorHex = hex;
                  })
                }
              />
              <SliderRow
                label="Keyboard opacity"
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
                label="Active key glow"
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
                label="Sustain pedal bar"
                checked={v.waterfall.keyboard.pedalIndicatorEnabled}
                onChange={(val) =>
                  updateProject((d) => {
                    d.visual.waterfall.keyboard.pedalIndicatorEnabled = val;
                  })
                }
              />
              <ToggleRow
                label="Hit line beam"
                checked={v.waterfall.hitLine.enabled}
                onChange={(val) =>
                  updateProject((d) => {
                    d.visual.waterfall.hitLine.enabled = val;
                  })
                }
              />
              {v.waterfall.hitLine.enabled && (
                <>
                  <ColorRow
                    label="Hit line color"
                    value={v.waterfall.hitLine.colorHex}
                    onChange={(hex) =>
                      updateProject((d) => {
                        d.visual.waterfall.hitLine.colorHex = hex;
                      })
                    }
                  />
                  <SliderRow
                    label="Beam intensity"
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
                </>
              )}
            </Section>

            <Section title="Lead-in & outro">
              <ToggleRow
                label="Auto lead-in (from top)"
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
                  <span className="text-[#959FB3]">Lead-in (from top)</span>
                  <span className="font-mono text-[#7ADAF5]">
                    {(timing.leadInMicros / 1_000_000).toFixed(2)} s
                  </span>
                </div>
              ) : (
                <SliderRow
                  label="Lead-in time"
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
                label="Outro tail"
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
                  Score {(timeline.durationMicros / 1_000_000).toFixed(1)}s + lead-in{' '}
                  {(timing.leadInMicros / 1_000_000).toFixed(2)}s + tail{' '}
                  {(timing.tailMicros / 1_000_000).toFixed(1)}s ={' '}
                  {(timing.totalDurationMicros / 1_000_000).toFixed(2)}s total
                </p>
              )}
            </Section>
          </>
        )}

        {activeTab === 'fx' && (
          <>
            <Section title="Deterministic particles">
              <ToggleRow
                label="Enable particles"
                checked={v.particles.enabled}
                onChange={(val) =>
                  updateProject((d) => {
                    d.visual.particles.enabled = val;
                  })
                }
              />
              <SliderRow
                label="Particles per key strike"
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
                label="Velocity-responsive emission"
                checked={v.particles.velocityResponsive}
                onChange={(val) =>
                  updateProject((d) => {
                    d.visual.particles.velocityResponsive = val;
                  })
                }
              />
              <SliderRow
                label="Particle size"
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
                label="Initial speed"
                value={v.particles.speed[1]}
                min={40}
                max={400}
                step={10}
                suffix=" px/s"
                onChange={(val) =>
                  updateProject((d) => {
                    d.visual.particles.speed = [Math.max(15, val * 0.3), val];
                  })
                }
              />
              <SliderRow
                label="Gravity (+down / -float)"
                value={v.particles.gravity}
                min={-240}
                max={320}
                step={10}
                onChange={(val) =>
                  updateProject((d) => {
                    d.visual.particles.gravity = val;
                  })
                }
              />
              <SliderRow
                label="Damping"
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
                label="Particle accent A"
                value={v.particles.palette[0] ?? '#7ADAF5'}
                onChange={(hex) =>
                  updateProject((d) => {
                    d.visual.particles.palette[0] = hex;
                  })
                }
              />
              <ColorRow
                label="Particle accent B"
                value={v.particles.palette[1] ?? '#B9A5FF'}
                onChange={(hex) =>
                  updateProject((d) => {
                    d.visual.particles.palette[1] = hex;
                  })
                }
              />
            </Section>

            <Section title="HDR Bloom">
              <ToggleRow
                label="Enable HDR Bloom"
                checked={v.bloom.enabled}
                onChange={(val) =>
                  updateProject((d) => {
                    d.visual.bloom.enabled = val;
                  })
                }
              />
              <SliderRow
                label="Threshold"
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
                label="Intensity"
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
                label="Radius"
                value={v.bloom.radiusPx}
                min={2}
                max={32}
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
            <Section title="Audio source">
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
                    {src}
                  </button>
                ))}
              </div>

              <SliderRow
                label="Master volume"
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
                label="Mute master audio"
                checked={project.audio.muted}
                onChange={(val) => {
                  sharedAudioEngine.setVolumeAndMute(project.audio.volume, val);
                  updateProject((d) => {
                    d.audio.muted = val;
                  });
                }}
              />
            </Section>

            <Section title="SpessaSynth SoundFont (SF2/SF3)">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="truncate text-[#8B94A8]" title={soundFontName ?? ''}>
                  {soundFontName ?? 'No SoundFont loaded'}
                </span>
                <div className="flex shrink-0 items-center gap-1.5">
                  {soundFontName && (
                    <button
                      type="button"
                      onClick={clearSoundFont}
                      className="rounded border border-[#2B3346] bg-[#141824] px-2 py-1 text-xs text-[#9BA4B8] hover:bg-[#1E2436] hover:text-[#ECEFF7]"
                    >
                      Clear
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
                    Load SoundFont
                  </button>
                </div>
              </div>
              {project.audio.source === 'synth' && !soundFontBuffer && (
                <p className="text-[11px] leading-relaxed text-amber-400/90">
                  Load a local .sf2 or .sf3 SoundFont to play or export synthesized piano audio.
                </p>
              )}
            </Section>

            <Section title="Recording alignment">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="truncate text-[#8B94A8]" title={externalAudioName ?? ''}>
                  {externalAudioName ?? 'No external audio loaded'}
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
                  Import audio
                </button>
              </div>
              <SliderRow
                label="Audio offset"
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
            <Section title="Format & resolution">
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
                <span className="text-[#959FB3]">Frame rate</span>
                <div className="flex overflow-hidden rounded border border-[#2B3346] bg-[#0B0D12]">
                  {([30, 60] as const).map((fps) => (
                    <button
                      key={fps}
                      type="button"
                      onClick={() => setFpsPreset(fps)}
                      className={`px-3 py-1 ${
                        project.export.fps.numerator === fps
                          ? 'bg-[#252D40] text-[#ECEFF7]'
                          : 'text-[#7F889C]'
                      }`}
                    >
                      {fps} FPS
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex items-center justify-between text-xs">
                <span className="text-[#959FB3]">Container</span>
                <select
                  value={`${project.export.container}:${project.export.videoCodec}`}
                  onChange={(e) => {
                    const [cont, vid] = e.target.value.split(':');
                    updateProject((d) => {
                      if (cont === 'webm') {
                        d.export = {
                          ...d.export,
                          container: 'webm',
                          videoCodec: 'vp9',
                          audioCodec: 'opus',
                        };
                      } else {
                        d.export = {
                          ...d.export,
                          container: 'mp4',
                          videoCodec: vid === 'h265' ? 'h265' : 'h264',
                          audioCodec: 'aac',
                        };
                      }
                    });
                  }}
                  className="rounded border border-[#2B3346] bg-[#181C27] px-2 py-1 text-xs text-[#E2E7F2]"
                >
                  <option
                    value="mp4:h264"
                    disabled={codecMatrix['mp4:h264']?.supported === false}
                  >
                    MP4 (H.264 + AAC){codecMatrix['mp4:h264']?.supported === false ? ' [Unsupported]' : ''}
                  </option>
                  <option
                    value="mp4:h265"
                    disabled={codecMatrix['mp4:h265']?.supported === false}
                  >
                    MP4 (HEVC + AAC){codecMatrix['mp4:h265']?.supported === false ? ' [Unsupported]' : ''}
                  </option>
                  <option
                    value="webm:vp9"
                    disabled={codecMatrix['webm:vp9']?.supported === false}
                  >
                    WebM (VP9 + Opus){codecMatrix['webm:vp9']?.supported === false ? ' [Unsupported]' : ''}
                  </option>
                </select>
              </div>

              <SliderRow
                label="Video bitrate"
                value={Math.round(project.export.videoBitrate / 1_000_000)}
                min={4}
                max={60}
                step={2}
                suffix=" Mbps"
                onChange={(mbps) =>
                  updateProject((d) => {
                    d.export.videoBitrate = mbps * 1_000_000;
                  })
                }
              />
            </Section>

            <Section title="Render & mux">
              <div className="flex items-center justify-between text-xs">
                <span className="text-[#8B94A8]">
                  {codecReport
                    ? `AAC: ${codecReport.nativeAacSupported ? 'Native' : 'WASM'} • Smoke: ${
                        codecReport.smokeTests.filter((s) => s.passed).length
                      }/${codecReport.smokeTests.length}`
                    : 'Encoder capability not probed yet'}
                </span>
                <button
                  type="button"
                  onClick={() => void probeCodecs()}
                  className="text-[#5BC0EB] hover:underline"
                >
                  Probe codecs
                </button>
              </div>

              {activeCodecSupport && !activeCodecSupport.supported && (
                <p className="rounded bg-amber-950/60 px-2.5 py-1.5 text-xs text-amber-200">
                  {activeCodecSupport.reason ?? 'Selected codec configuration is unsupported on this GPU.'}
                </p>
              )}

              {!isExporting ? (
                <button
                  type="button"
                  disabled={!timeline || activeCodecSupport?.supported === false}
                  onClick={() => void handleStartExport()}
                  className="w-full rounded-md bg-[#5BC0EB] py-2 text-xs font-semibold text-[#0B0D12] transition hover:bg-[#77CCE0] disabled:opacity-40"
                >
                  Export {project.export.width}×{project.export.height}{' '}
                  {project.export.container.toUpperCase()}
                </button>
              ) : (
                <button
                  type="button"
                  onClick={cancelExport}
                  className="w-full rounded-md border border-rose-500/50 bg-rose-500/15 py-2 text-xs font-semibold text-rose-200 transition hover:bg-rose-500/25"
                >
                  Cancel export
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
                      Frame {exportProgress.frame} / {exportProgress.totalFrames}
                    </span>
                    <span>{exportProgress.currentFps.toFixed(1)} fps</span>
                  </div>
                  <div className="flex justify-between text-[#6F788E]">
                    <span>ETA {exportProgress.etaSeconds.toFixed(1)}s</span>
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
                    Export complete ({lastExportResult.averageFps.toFixed(1)} fps avg)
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
