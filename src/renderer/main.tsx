import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { LocalePreference } from '../shared/locale';
import { StudioWorkbench } from './components/StudioWorkbench';
import { initializeLocale, setLocalePreference } from './locale';
import { P0VerificationApp } from './p0/P0VerificationApp';
import './styles.css';

function RootRouter({ initialPreference }: { initialPreference: LocalePreference }) {
  const [localePreference, setPreference] = useState(initialPreference);
  const [mode, setMode] = useState<'loading' | 'studio' | 'p0'>('loading');

  useEffect(() => {
    if (!window.fermata?.getP0Config) {
      const params = new URLSearchParams(window.location.search);
      setMode(params.get('mode') === 'p0' ? 'p0' : 'studio');
      return;
    }
    void window.fermata.getP0Config().then((cfg) => {
      const params = new URLSearchParams(window.location.search);
      if (cfg.verifyReportPath || params.get('mode') === 'p0') {
        setMode('p0');
      } else {
        setMode('studio');
      }
    });
  }, []);

  if (mode === 'loading') {
    return <div className="h-screen w-screen bg-[#0B0D12]" />;
  }
  if (mode === 'p0') {
    return <P0VerificationApp />;
  }
  return (
    <StudioWorkbench
      localePreference={localePreference}
      onLocalePreferenceChange={async (preference) => {
        await setLocalePreference(preference);
        setPreference(preference);
      }}
    />
  );
}

void initializeLocale().then((initialPreference) => {
  const rootEl = document.getElementById('root');
  if (rootEl) {
    createRoot(rootEl).render(
      <StrictMode>
        <RootRouter initialPreference={initialPreference} />
      </StrictMode>,
    );
  }
});
