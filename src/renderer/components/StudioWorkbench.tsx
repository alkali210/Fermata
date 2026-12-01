import { useEffect, useRef, useState } from 'react';
import { parseProjectDocument, serializeProjectDocument } from '@core/model/persistence';
import { useProjectStore } from '../store/useProjectStore';
import { InspectorPanel, type InspectorTabId } from './InspectorPanel';
import { StageCanvas } from './StageCanvas';
import { TopBar } from './TopBar';
import { TransportBar } from './TransportBar';

export function StudioWorkbench() {
  const [activeTab, setActiveTab] = useState<InspectorTabId>('waterfall');
  const smokeStartedRef = useRef(false);

  const togglePlay = useProjectStore((s) => s.togglePlay);
  const undo = useProjectStore((s) => s.undo);
  const redo = useProjectStore((s) => s.redo);
  const seekToMicros = useProjectStore((s) => s.seekToMicros);

  // Keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'SELECT' || target.tagName === 'TEXTAREA')) {
        if (e.code === 'Space' && (target as HTMLInputElement).type === 'range') {
          // Allow Space to control transport instead of slider toggle
        } else {
          return;
        }
      }

      if (e.code === 'Space') {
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
        seekToMicros(useProjectStore.getState().project.trim.startMicros);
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
      const cfg = await window.fermata.getP0Config();
      if (!cfg.uiSmokeReportPath) return;

      const store = useProjectStore.getState();
      try {
        await store.loadDemoScore();
        await store.probeCodecs();

        // Exercise Undo/Redo + Project Persistence round-trip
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

        // Seek halfway so StageCanvas draws an active frame
        store.seekToMicros(2_000_000);
        await new Promise((r) => setTimeout(r, 250));

        // 16:9 export smoke (60 frames = 1s)
        store.setAspectRatioPreset('16:9', '1080p');
        const res16x9 = await useProjectStore
          .getState()
          .startExport('ui-smoke-16x9.mp4', 60);

        // 9:16 vertical export smoke (60 frames = 1s)
        useProjectStore.getState().setAspectRatioPreset('9:16', '1080p');
        const res9x16 = await useProjectStore
          .getState()
          .startExport('ui-smoke-9x16.mp4', 60);

        const passed = Boolean(
          useProjectStore.getState().timeline &&
            useProjectStore.getState().scoreLayoutIndex &&
            modifiedIntensity === 1.25 &&
            undoneIntensity === 0.7 &&
            redoneIntensity === 1.25 &&
            roundTripDoc.visual.bloom.intensity === 1.25 &&
            res16x9 &&
            res16x9.bytesWritten > 1024 &&
            res9x16 &&
            res9x16.bytesWritten > 1024,
        );

        await window.fermata.writeJsonFile(cfg.uiSmokeReportPath, {
          passed,
          title: useProjectStore.getState().project.title,
          tracks: useProjectStore.getState().project.tracks.length,
          systems: useProjectStore.getState().scoreLayoutIndex?.systems.length ?? 0,
          undoRedoVerified: undoneIntensity === 0.7 && redoneIntensity === 1.25,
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
      <TopBar onJumpToExportTab={() => setActiveTab('export')} />
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <StageCanvas />
        <InspectorPanel activeTab={activeTab} onChangeTab={setActiveTab} />
      </div>
      <TransportBar />
    </div>
  );
}
