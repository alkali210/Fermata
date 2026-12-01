import {
  Download,
  FileAudio,
  FolderOpen,
  Music,
  Redo2,
  RotateCcw,
  Save,
  Sliders,
  Sparkles,
  Undo2,
} from 'lucide-react';
import { buildDefaultExportFileName, sanitizeFileNameStem } from '@core/model/filename';
import { parseProjectDocument, parseVisualPreset, serializeProjectDocument, serializeVisualPreset } from '@core/model/persistence';
import { useProjectStore } from '../store/useProjectStore';

interface TopBarProps {
  onJumpToExportTab: () => void;
}

export function TopBar({ onJumpToExportTab }: TopBarProps) {
  const project = useProjectStore((s) => s.project);
  const timeline = useProjectStore((s) => s.timeline);
  const pastCount = useProjectStore((s) => s.past.length);
  const futureCount = useProjectStore((s) => s.future.length);
  const isExporting = useProjectStore((s) => s.isExporting);

  const loadScoreBytes = useProjectStore((s) => s.loadScoreBytes);
  const loadDemoScore = useProjectStore((s) => s.loadDemoScore);
  const setProjectDocument = useProjectStore((s) => s.setProjectDocument);
  const applyVisualPreset = useProjectStore((s) => s.applyVisualPreset);
  const resetVisualDefaults = useProjectStore((s) => s.resetVisualDefaults);
  const undo = useProjectStore((s) => s.undo);
  const redo = useProjectStore((s) => s.redo);
  const setAspectRatioPreset = useProjectStore((s) => s.setAspectRatioPreset);

  const isPortrait = project.export.height > project.export.width;

  const handleOpenScore = async () => {
    const file = await window.fermata.openFile('score');
    if (file) {
      await loadScoreBytes(new Uint8Array(file.bytes), file.fileName, file.filePath);
    }
  };

  const handleOpenProject = async () => {
    const file = await window.fermata.openFile('project');
    if (!file) return;
    try {
      const json = new TextDecoder('utf-8').decode(new Uint8Array(file.bytes));
      const doc = parseProjectDocument(json);
      await setProjectDocument(doc);
    } catch (err) {
      useProjectStore.setState({ scoreError: (err as Error).message });
    }
  };

  const handleSaveProject = async () => {
    try {
      const content = serializeProjectDocument(project);
      const safeName = buildDefaultExportFileName(
        project.score?.fileName,
        project.title,
        'fermata.json',
        'fermata-project',
      );
      await window.fermata.saveTextFile({
        kind: 'project',
        defaultName: safeName,
        content,
      });
    } catch (err) {
      useProjectStore.setState({ scoreError: `Failed to save project: ${(err as Error).message}` });
    }
  };

  const handleLoadPreset = async () => {
    const file = await window.fermata.openFile('preset');
    if (!file) return;
    try {
      const json = new TextDecoder('utf-8').decode(new Uint8Array(file.bytes));
      applyVisualPreset(parseVisualPreset(json));
    } catch (err) {
      useProjectStore.setState({ scoreError: (err as Error).message });
    }
  };

  const handleSavePreset = async () => {
    const content = serializeVisualPreset(project.visual);
    const safeName = `${sanitizeFileNameStem(project.visual.name, 'preset')}.preset.json`;
    await window.fermata.saveTextFile({
      kind: 'preset',
      defaultName: safeName,
      content,
    });
  };

  return (
    <header className="flex min-h-12 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[#222838] bg-[#11141C] px-3 py-1.5 select-none">
      <div className="flex items-center gap-3">
        <div className="flex items-center gap-2">
          <span className="flex h-6 w-6 items-center justify-center rounded-md bg-[#5BC0EB]/15 text-[#5BC0EB]">
            <Music className="h-3.5 w-3.5" />
          </span>
          <span className="text-sm font-semibold tracking-tight text-[#ECEFF7]">Fermata</span>
        </div>

        <div className="h-4 w-px bg-[#252B3B]" />

        <span className="max-w-56 truncate text-xs text-[#9BA4B8]" title={project.title}>
          {timeline ? project.title : 'No score loaded'}
        </span>

        <div className="ml-1 flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => void handleOpenScore()}
            className="flex items-center gap-1.5 rounded-md border border-[#2A3142] bg-[#181C27] px-2.5 py-1 text-xs font-medium text-[#E8ECF4] transition hover:border-[#3A4358] hover:bg-[#1F2534]"
          >
            <FolderOpen className="h-3.5 w-3.5 text-[#5BC0EB]" />
            Open score
          </button>
          <button
            type="button"
            onClick={() => void loadDemoScore()}
            className="flex items-center gap-1.5 rounded-md border border-[#2A3142] bg-[#181C27] px-2.5 py-1 text-xs font-medium text-[#C8D0E0] transition hover:border-[#3A4358] hover:bg-[#1F2534]"
          >
            <Sparkles className="h-3.5 w-3.5 text-[#E8B86D]" />
            Demo
          </button>
        </div>
      </div>

      <div className="flex items-center gap-1.5">
        <button
          type="button"
          onClick={() => void handleOpenProject()}
          title="Open project JSON"
          className="flex items-center gap-1 rounded-md px-2 py-1 text-xs text-[#9BA4B8] transition hover:bg-[#1B202D] hover:text-[#ECEFF7]"
        >
          <FileAudio className="h-3.5 w-3.5" />
          Open project
        </button>
        <button
          type="button"
          onClick={() => void handleSaveProject()}
          title="Save project JSON"
          className="flex items-center gap-1 rounded-md px-2 py-1 text-xs text-[#9BA4B8] transition hover:bg-[#1B202D] hover:text-[#ECEFF7]"
        >
          <Save className="h-3.5 w-3.5" />
          Save
        </button>

        <div className="mx-1 h-4 w-px bg-[#252B3B]" />

        <button
          type="button"
          onClick={() => void handleLoadPreset()}
          title="Import visual preset JSON"
          className="flex items-center gap-1 rounded-md px-2 py-1 text-xs text-[#9BA4B8] transition hover:bg-[#1B202D] hover:text-[#ECEFF7]"
        >
          <Sliders className="h-3.5 w-3.5" />
          Load preset
        </button>
        <button
          type="button"
          onClick={() => void handleSavePreset()}
          title="Export visual preset JSON"
          className="rounded-md px-2 py-1 text-xs text-[#9BA4B8] transition hover:bg-[#1B202D] hover:text-[#ECEFF7]"
        >
          Save preset
        </button>
        <button
          type="button"
          onClick={resetVisualDefaults}
          title="Restore visual defaults"
          className="rounded-md p-1.5 text-[#9BA4B8] transition hover:bg-[#1B202D] hover:text-[#ECEFF7]"
        >
          <RotateCcw className="h-3.5 w-3.5" />
        </button>

        <div className="mx-1 h-4 w-px bg-[#252B3B]" />

        <button
          type="button"
          onClick={undo}
          disabled={pastCount === 0}
          title="Undo (Ctrl+Z)"
          className="rounded-md p-1.5 text-[#C8D0E0] transition hover:bg-[#1B202D] disabled:opacity-30"
        >
          <Undo2 className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          onClick={redo}
          disabled={futureCount === 0}
          title="Redo (Ctrl+Y)"
          className="rounded-md p-1.5 text-[#C8D0E0] transition hover:bg-[#1B202D] disabled:opacity-30"
        >
          <Redo2 className="h-3.5 w-3.5" />
        </button>

        <div className="mx-1 h-4 w-px bg-[#252B3B]" />

        <div className="flex overflow-hidden rounded-md border border-[#2A3142] bg-[#0F1219] text-xs">
          <button
            type="button"
            onClick={() => setAspectRatioPreset('16:9')}
            className={`px-2 py-1 transition ${
              !isPortrait ? 'bg-[#242B3D] font-medium text-[#ECEFF7]' : 'text-[#7F889C] hover:text-[#C8D0E0]'
            }`}
          >
            16:9
          </button>
          <button
            type="button"
            onClick={() => setAspectRatioPreset('9:16')}
            className={`px-2 py-1 transition ${
              isPortrait ? 'bg-[#242B3D] font-medium text-[#ECEFF7]' : 'text-[#7F889C] hover:text-[#C8D0E0]'
            }`}
          >
            9:16
          </button>
        </div>

        <button
          type="button"
          onClick={onJumpToExportTab}
          className="ml-1 flex items-center gap-1.5 rounded-md bg-[#5BC0EB] px-3 py-1 text-xs font-semibold text-[#0B0D12] transition hover:bg-[#77CCE0]"
        >
          <Download className="h-3.5 w-3.5" />
          {isExporting ? 'Exporting...' : 'Export'}
        </button>
      </div>
    </header>
  );
}
