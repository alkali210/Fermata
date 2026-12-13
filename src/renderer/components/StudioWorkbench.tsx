import { useEffect, useRef, useState } from 'react';
import { strToU8, zipSync } from 'fflate';
import { parseProjectDocument, serializeProjectDocument } from '@core/model/persistence';
import { resolveCompositionTiming } from '@core/model/timing';
import { asCompositionMicros } from '@core/time/clock';
import type { LocalePreference } from '../../shared/locale';
import { useProjectStore } from '../store/useProjectStore';
import { InspectorPanel, type InspectorTabId } from './InspectorPanel';
import { StageCanvas } from './StageCanvas';
import { TopBar } from './TopBar';
import { markTrim, stepFrame } from './transportActions';
import { TransportBar } from './TransportBar';

function buildSmokeWavBytes(durationSec = 1.5, sampleRate = 48000): Uint8Array {
  const numFrames = Math.ceil(durationSec * sampleRate);
  const dataBytes = numFrames * 4; // stereo 16-bit PCM
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);
  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 2, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 4, true);
  view.setUint16(32, 4, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataBytes, true);
  for (let i = 0; i < numFrames; i++) {
    const sample = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 6000);
    view.setInt16(44 + i * 4, sample, true);
    view.setInt16(44 + i * 4 + 2, sample, true);
  }
  return new Uint8Array(buf);
}

export function StudioWorkbench({
  localePreference,
  onLocalePreferenceChange,
}: {
  localePreference: LocalePreference;
  onLocalePreferenceChange: (preference: LocalePreference) => Promise<void>;
}) {
  const [activeTab, setActiveTab] = useState<InspectorTabId>('waterfall');
  const smokeStartedRef = useRef(false);
  const gpuUncapturedErrorsRef = useRef<string[]>([]);

  const togglePlay = useProjectStore((s) => s.togglePlay);
  const undo = useProjectStore((s) => s.undo);
  const redo = useProjectStore((s) => s.redo);
  const seekToMicros = useProjectStore((s) => s.seekToMicros);
  const timeline = useProjectStore((s) => s.timeline);
  const projectTitle = useProjectStore((s) => s.project.title);

  useEffect(() => {
    document.title = timeline && projectTitle ? `${projectTitle} — Fermata` : 'Fermata';
  }, [timeline, projectTitle]);

  // Keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'SELECT' ||
          target.tagName === 'OPTION' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable ||
          Boolean(target.closest('select')))
      ) {
        // Sliders edit project history. Keep native Home/arrow behavior and
        // leave text input undo to the focused editor.
        const slider = target instanceof HTMLInputElement && target.type === 'range';
        const historyKey = (e.ctrlKey || e.metaKey) && ['z', 'y'].includes(e.key.toLowerCase());
        if (!slider || (!['Space', 'KeyI', 'KeyO'].includes(e.code) && !historyKey)) return;
      }

      if (!e.ctrlKey && !e.metaKey && !e.altKey && ['ArrowLeft', 'ArrowRight', 'KeyI', 'KeyO'].includes(e.code)) {
        e.preventDefault();
        if (e.code === 'ArrowLeft' || e.code === 'ArrowRight') stepFrame(e.code === 'ArrowLeft' ? -1 : 1);
        else if (!e.repeat) markTrim(e.code === 'KeyI' ? 'in' : 'out');
      } else if (e.code === 'Space') {
        const button = target?.closest('button');
        if (button?.matches(':focus-visible')) return;
        e.preventDefault();
        void togglePlay();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && !e.shiftKey) {
        e.preventDefault();
        undo();
      } else if (
        (e.ctrlKey || e.metaKey) &&
        (e.key.toLowerCase() === 'y' || (e.key.toLowerCase() === 'z' && e.shiftKey))
      ) {
        e.preventDefault();
        redo();
      } else if (e.code === 'Home') {
        e.preventDefault();
        const st = useProjectStore.getState();
        const maxUs = resolveCompositionTiming(st.project, st.timeline).totalDurationMicros;
        seekToMicros(Math.min(st.project.trim.startMicros, maxUs));
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [togglePlay, undo, redo, seekToMicros]);

  // Automated --ui-smoke runner for end-to-end verification in real Electron
  useEffect(() => {
    if (smokeStartedRef.current) return;
    smokeStartedRef.current = true;

    void (async () => {
      if (!window.fermata?.getP0Config) return;
      const cfg = await window.fermata.getP0Config();
      if (!cfg.uiSmokeReportPath) return;

      const store = useProjectStore.getState();
      try {
        // Verify MXL import -> project JSON save -> project JSON reopen round-trip
        const mxlContainer =
          '<?xml version="1.0" encoding="UTF-8"?><container><rootfiles><rootfile full-path="score.musicxml"/></rootfiles></container>';
        const mxlDemo = await (async () => {
          await store.loadDemoScore();
          const demoXml = useProjectStore.getState().scoreAsset?.rawXml ?? '';
          return zipSync({
            'META-INF/container.xml': strToU8(mxlContainer),
            'score.musicxml': strToU8(demoXml),
          });
        })();
        await store.loadScoreBytes(mxlDemo, 'smoke_roundtrip.mxl');
        const mxlProjectJson = serializeProjectDocument(useProjectStore.getState().project);
        await store.setProjectDocument(parseProjectDocument(mxlProjectJson));
        const mxlReopenVerified = Boolean(
          useProjectStore.getState().timeline?.performanceNotes.length &&
            useProjectStore.getState().scoreAsset?.format === 'mxl' &&
            !useProjectStore.getState().scoreError,
        );

        await store.loadDemoScore();
        await store.loadExternalAudioBytes(buildSmokeWavBytes(1.5), 'smoke_audio.wav');
        await store.probeCodecs();

        // Exercise Undo/Redo + Project Persistence round-trip
        const initialIntensity = useProjectStore.getState().project.visual.bloom.intensity;
        store.updateProject((d) => {
          d.visual.bloom.intensity = 1.25;
        });
        const modifiedIntensity = useProjectStore.getState().project.visual.bloom.intensity;
        store.undo();
        const undoneIntensity = useProjectStore.getState().project.visual.bloom.intensity;
        store.redo();
        const redoneIntensity = useProjectStore.getState().project.visual.bloom.intensity;
        const roundTripDoc = parseProjectDocument(
          serializeProjectDocument(useProjectStore.getState().project),
        );

        // Seek into active note range so StageCanvas draws active frames across new GPU styles
        store.updateProject((d) => {
          d.visual.particles.style = 'stardust';
          d.visual.waterfall.hitLine.beamStyle = 'filament';
          d.visual.waterfall.noteStyle = 'glass-capsule';
          d.visual.waterfall.stageColor.mode = 'stage-gradient';
        }, false);
        store.seekToMicros(3_500_000);
        await new Promise((r) => setTimeout(r, 150));
        store.updateProject((d) => {
          d.visual.particles.style = 'star-veil';
        }, false);
        await new Promise((r) => setTimeout(r, 150));
        store.updateProject((d) => {
          d.visual.particles.style = 'ribbon';
          d.visual.waterfall.hitLine.beamStyle = 'steady';
          d.visual.waterfall.noteStyle = 'crystal';
          d.visual.waterfall.stageColor.preset = 'sapphire-ruby';
          d.visual.waterfall.stageColor.angleDegrees = 35;
        }, false);
        await new Promise((r) => setTimeout(r, 150));
        store.updateProject((d) => {
          d.visual.layout.gapPx = 16;
          Object.assign(d.visual.layout.score, { widthRatio: 0.55, offsetXRatio: 0.02 });
          Object.assign(d.visual.layout.media, { widthRatio: 0.43, offsetXRatio: 0.57, heightRatio: 0.78 });
          d.visual.layout.media.fadeEdge = 'left';
          d.visual.layout.waterfall.measureLines = true;
          d.visual.layout.waterfall.keyGroupLines = true;
          d.visual.background = {
            kind: 'scene', sceneId: 'aurora-v1', sourcePath: '', fit: 'cover',
            opacity: 1, blurPx: 0, colorHex: '#000000',
          };
          d.visual.particles.style = 'mixed';
          d.visual.particles.overlayStyle = 'mist';
          d.visual.waterfall.noteStyle = 'flat';
          d.visual.waterfall.stageColor.mode = 'tracks';
        }, false);
        store.seekToMicros(500_000);
        await new Promise((r) => setTimeout(r, 150));

        // Cover the first strike in both exports, accounting for their different lead-ins.
        const exportStrike = async (aspect: '16:9' | '9:16', file: string) => {
          store.setAspectRatioPreset(aspect, '1080p');
          if (aspect === '9:16') {
            store.updateProject(({ visual }) => {
              visual.waterfall.hitLine.beamStyle = 'filament';
              visual.particles.style = 'star-veil';
              visual.particles.overlayStyle = 'off';
            }, false);
          }
          const { project, timeline } = useProjectStore.getState();
          const { leadInMicros } = resolveCompositionTiming(project, timeline);
          const start = Math.max(0, leadInMicros - 250_000);
          store.updateProject((d) => {
            d.trim = {
              startMicros: asCompositionMicros(start),
              endMicros: asCompositionMicros(start + 1_000_000),
            };
          }, false);
          return store.startExport(file);
        };
        const res16x9 = await exportStrike('16:9', 'ui-smoke-16x9.mp4');
        const res9x16 = await exportStrike('9:16', 'ui-smoke-9x16.mp4');

        const passed = Boolean(
          useProjectStore.getState().timeline &&
            useProjectStore.getState().scoreLayoutIndex &&
            mxlReopenVerified &&
            modifiedIntensity === 1.25 &&
            undoneIntensity === initialIntensity &&
            redoneIntensity === 1.25 &&
            roundTripDoc.visual.bloom.intensity === 1.25 &&
            res16x9 &&
            res16x9.totalFrames === 60 &&
            res16x9.bytesWritten > 1024 &&
            res9x16 &&
            res9x16.totalFrames === 60 &&
            res9x16.bytesWritten > 1024 &&
            gpuUncapturedErrorsRef.current.length === 0,
        );

        await window.fermata.writeJsonFile(cfg.uiSmokeReportPath, {
          passed,
          title: useProjectStore.getState().project.title,
          tracks: useProjectStore.getState().project.tracks.length,
          systems: useProjectStore.getState().scoreLayoutIndex?.systems.length ?? 0,
          mxlReopenVerified,
          undoRedoVerified: undoneIntensity === initialIntensity && redoneIntensity === 1.25,
          gpuErrors: gpuUncapturedErrorsRef.current,
          export16x9: res16x9,
          export9x16: res9x16,
        });
        await window.fermata.quitWithCode(passed ? 0 : 1);
      } catch (err) {
        await window.fermata.writeJsonFile(cfg.uiSmokeReportPath, {
          passed: false,
          error: (err as Error).message,
        });
        await window.fermata.quitWithCode(1);
      }
    })();
  }, []);

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-[#0B0D12] text-[#E8ECF4]">
      <TopBar
        onJumpToExportTab={() => setActiveTab('export')}
        localePreference={localePreference}
        onLocalePreferenceChange={onLocalePreferenceChange}
      />
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <StageCanvas
          editScore={activeTab === 'score'}
          onGpuReady={(ctx) => {
            ctx.device.addEventListener('uncapturederror', (event) => {
              gpuUncapturedErrorsRef.current.push(event.error.message);
            });
          }}
        />
        <InspectorPanel activeTab={activeTab} onChangeTab={setActiveTab} />
      </div>
      <TransportBar />
    </div>
  );
}
