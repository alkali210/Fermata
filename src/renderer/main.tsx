import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';

function App() {
  return (
    <main className="flex h-full items-center justify-center bg-zinc-950 text-zinc-100">
      <div className="rounded-xl border border-zinc-800 bg-zinc-900/70 px-6 py-5 shadow-xl">
        <h1 className="text-lg font-semibold tracking-tight">Fermata v0.1 — P0 Shell</h1>
        <p className="mt-1 text-sm text-zinc-400">
          Electron + WebGPU + WebCodecs verification workbench initializing.
        </p>
      </div>
    </main>
  );
}

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
