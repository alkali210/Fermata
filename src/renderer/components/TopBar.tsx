import { useEffect, useState } from 'react';
import {
  Download,
  FileAudio,
  FolderOpen,
  Languages,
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
import { isLocalePreference, type LocalePreference } from '../../shared/locale';
import { localizeDiagnostic, t } from '../locale';
import { useProjectStore } from '../store/useProjectStore';

interface TopBarProps {
  onJumpToExportTab: () => void;
  localePreference: LocalePreference;
  onLocalePreferenceChange: (preference: LocalePreference) => Promise<void>;
}

export function TopBar({ onJumpToExportTab, localePreference, onLocalePreferenceChange }: TopBarProps) {
  const [isMaximized, setIsMaximized] = useState(false);
  const [savingLocale, setSavingLocale] = useState(false);
  const [localeSaveFailed, setLocaleSaveFailed] = useState(false);

  const project = useProjectStore((s) => s.project);
  const timeline = useProjectStore((s) => s.timeline);
  const isNewProject = useProjectStore((s) => s.isNewProject);
  const pastCount = useProjectStore((s) => s.past.length);
  const futureCount = useProjectStore((s) => s.future.length);
  const isExporting = useProjectStore((s) => s.isExporting);
  const isLoadingScore = useProjectStore((s) => s.isLoadingScore);

  useEffect(() => {
    const wc = window.fermata?.windowControls;
    if (!wc) return;
    void wc.isMaximized().then(setIsMaximized).catch(() => {});
    return wc.onMaximizedChange(setIsMaximized);
  }, []);

  const loadScoreBytes = useProjectStore((s) => s.loadScoreBytes);
  const loadDemoScore = useProjectStore((s) => s.loadDemoScore);
  const setProjectDocument = useProjectStore((s) => s.setProjectDocument);
  const applyVisualPreset = useProjectStore((s) => s.applyVisualPreset);
  const resetVisualDefaults = useProjectStore((s) => s.resetVisualDefaults);
  const undo = useProjectStore((s) => s.undo);
  const redo = useProjectStore((s) => s.redo);
  const setAspectRatioPreset = useProjectStore((s) => s.setAspectRatioPreset);

  const isPortrait = project.export.height > project.export.width;
  const titleTooltip = isNewProject && project.title === 'Untitled Score' ? t('Untitled Score') : project.title;

  const handleOpenScore = async () => {
    const file = await window.fermata.openFile('score');
    if (file) {
      await loadScoreBytes(file.bytes, file.fileName, file.filePath);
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
      useProjectStore.setState({ scoreError: localizeDiagnostic((err as Error).message, 'Failed to open project') });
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
      useProjectStore.setState({ scoreError: t('Failed to save project: {detail}', { detail: localizeDiagnostic((err as Error).message) }) });
    }
  };

  const handleLoadPreset = async () => {
    const file = await window.fermata.openFile('preset');
    if (!file) return;
    try {
      const json = new TextDecoder('utf-8').decode(new Uint8Array(file.bytes));
      applyVisualPreset(parseVisualPreset(json));
    } catch (err) {
      useProjectStore.setState({ scoreError: localizeDiagnostic((err as Error).message, 'Failed to load visual preset') });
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
    <header
      onDoubleClick={(e) => {
        if ((e.target as HTMLElement).closest('.app-no-drag')) return;
        void window.fermata?.windowControls?.toggleMaximize();
      }}
      className="app-drag-region flex h-10 shrink-0 items-center justify-between gap-2 border-b border-[#1E2433] bg-[#10131B] pl-3 select-none"
    >
      <div className="flex min-w-0 items-center gap-2.5">
        <div className="flex shrink-0 items-center gap-2">
          <span className="flex h-6 w-6 items-center justify-center rounded-md bg-[#5BC0EB]/15 text-[#5BC0EB]">
            <Music className="h-3.5 w-3.5" />
          </span>
          <span className="text-sm font-semibold tracking-tight text-[#ECEFF7]">Fermata</span>
        </div>

        <div className="h-4 w-px shrink-0 bg-[#252B3B]" />

        <span className="max-w-48 truncate text-xs text-[#9BA4B8]" title={titleTooltip}>
          {timeline ? project.title : t('No score loaded')}
        </span>

        <div className="app-no-drag ml-1 flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            disabled={isLoadingScore}
            onClick={() => void handleOpenScore()}
            className="flex items-center gap-1.5 rounded-md border border-[#2A3142] bg-[#181C27] px-2.5 py-1 text-xs font-medium text-[#E8ECF4] transition hover:border-[#3A4358] hover:bg-[#1F2534]"
          >
            <FolderOpen className="h-3.5 w-3.5 text-[#5BC0EB]" />
            {t('Open score')}
          </button>
          <button
            type="button"
            onClick={() => void loadDemoScore()}
            className="flex items-center gap-1.5 rounded-md border border-[#2A3142] bg-[#181C27] px-2.5 py-1 text-xs font-medium text-[#C8D0E0] transition hover:border-[#3A4358] hover:bg-[#1F2534]"
          >
            <Sparkles className="h-3.5 w-3.5 text-[#E8B86D]" />
            {t('Demo')}
          </button>
        </div>
      </div>

      <div className="flex shrink-0 items-center">
        <div className="app-no-drag flex items-center gap-1 pr-2">
          <button
            type="button"
            disabled={isExporting}
            onClick={() => void handleOpenProject()}
            title={t('Open project JSON')}
            className="flex items-center gap-1 rounded-md px-2 py-1 text-xs text-[#9BA4B8] transition hover:bg-[#1B202D] hover:text-[#ECEFF7] disabled:opacity-50"
          >
            <FileAudio className="h-3.5 w-3.5" />
            {t('Open project')}
          </button>
          <button
            type="button"
            onClick={() => void handleSaveProject()}
            title={t('Save project JSON')}
            className="flex items-center gap-1 rounded-md px-2 py-1 text-xs text-[#9BA4B8] transition hover:bg-[#1B202D] hover:text-[#ECEFF7]"
          >
            <Save className="h-3.5 w-3.5" />
            {t('Save')}
          </button>

          <div className="mx-1 h-4 w-px bg-[#252B3B]" />

          <button
            type="button"
            onClick={() => void handleLoadPreset()}
            title={t('Import visual preset JSON')}
            className="flex items-center gap-1 rounded-md px-2 py-1 text-xs text-[#9BA4B8] transition hover:bg-[#1B202D] hover:text-[#ECEFF7]"
          >
            <Sliders className="h-3.5 w-3.5" />
            {t('Load preset')}
          </button>
          <button
            type="button"
            onClick={() => void handleSavePreset()}
            title={t('Export visual preset JSON')}
            className="rounded-md px-2 py-1 text-xs text-[#9BA4B8] transition hover:bg-[#1B202D] hover:text-[#ECEFF7]"
          >
            {t('Save preset')}
          </button>
          <button
            type="button"
            onClick={resetVisualDefaults}
            title={t('Restore visual defaults')}
            className="rounded-md p-1.5 text-[#9BA4B8] transition hover:bg-[#1B202D] hover:text-[#ECEFF7]"
          >
            <RotateCcw className="h-3.5 w-3.5" />
          </button>

          <div className="mx-1 h-4 w-px bg-[#252B3B]" />

          <button
            type="button"
            onClick={undo}
            disabled={pastCount === 0}
            title={t('Undo (Ctrl+Z)')}
            className="rounded-md p-1.5 text-[#C8D0E0] transition hover:bg-[#1B202D] disabled:opacity-30"
          >
            <Undo2 className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={redo}
            disabled={futureCount === 0}
            title={t('Redo (Ctrl+Y)')}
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
            {t(isExporting ? 'Exporting...' : 'Export')}
          </button>
          <div className="relative ml-1 shrink-0">
            <label className="relative flex size-7 items-center justify-center rounded-md text-[#9BA4B8] hover:bg-[#1B202D] focus-within:ring-1 focus-within:ring-[#5BC0EB]">
              <Languages className="h-3.5 w-3.5" aria-hidden="true" />
              <select
                aria-label={t('Interface language')}
                title={t('Interface language')}
                value={localePreference}
                disabled={savingLocale}
                onChange={async (event) => {
                  const preference = event.currentTarget.value;
                  if (!isLocalePreference(preference) || preference === localePreference) return;
                  setLocaleSaveFailed(false);
                  setSavingLocale(true);
                  try {
                    await onLocalePreferenceChange(preference);
                  } catch {
                    setLocaleSaveFailed(true);
                  } finally {
                    setSavingLocale(false);
                  }
                }}
                className="studio-select absolute inset-0 size-full opacity-0"
              >
                <option value="system">{t('System default')}</option>
                <option value="en" lang="en">English</option>
                <option value="zh-CN" lang="zh-CN">简体中文</option>
              </select>
            </label>
            {localeSaveFailed && (
              <p role="alert" className="absolute right-0 top-full z-10 mt-1 w-max rounded-md border border-rose-500/40 bg-[#24191F] px-2 py-1 text-xs text-rose-200">
                {t('Could not save the language setting.')}
              </p>
            )}
          </div>
        </div>

        {/* Native-style Windows 11 caption buttons */}
        <div className="app-no-drag ml-1 flex h-10 items-stretch border-l border-[#1E2433]">
          <button
            type="button"
            aria-label={t('Minimize window')}
            title={t('Minimize')}
            onClick={() => void window.fermata?.windowControls?.minimize()}
            className="flex h-10 w-[46px] items-center justify-center text-[#9BA4B8] transition-colors hover:bg-white/[0.08] hover:text-[#ECEFF7]"
          >
            <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
              <line x1="0.5" y1="5" x2="9.5" y2="5" stroke="currentColor" strokeWidth="1" />
            </svg>
          </button>
          <button
            type="button"
            aria-label={t(isMaximized ? 'Restore window' : 'Maximize window')}
            title={t(isMaximized ? 'Restore Down' : 'Maximize')}
            onClick={() => void window.fermata?.windowControls?.toggleMaximize()}
            className="flex h-10 w-[46px] items-center justify-center text-[#9BA4B8] transition-colors hover:bg-white/[0.08] hover:text-[#ECEFF7]"
          >
            {isMaximized ? (
              <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
                <path
                  d="M2.5 2.5V0.5H9.5V7.5H7.5M0.5 2.5H7.5V9.5H0.5V2.5Z"
                  stroke="currentColor"
                  strokeWidth="1"
                />
              </svg>
            ) : (
              <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
                <rect x="0.5" y="0.5" width="9" height="9" stroke="currentColor" strokeWidth="1" />
              </svg>
            )}
          </button>
          <button
            type="button"
            aria-label={t('Close window')}
            title={t('Close')}
            onClick={() => void window.fermata?.windowControls?.close()}
            className="flex h-10 w-[46px] items-center justify-center text-[#9BA4B8] transition-colors hover:bg-[#C42B1C] hover:text-white"
          >
            <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
              <path
                d="M1 1L9 9M9 1L1 9"
                stroke="currentColor"
                strokeWidth="1.1"
                strokeLinecap="square"
              />
            </svg>
          </button>
        </div>
      </div>
    </header>
  );
}
