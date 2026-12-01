import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { P0VerificationApp } from './p0/P0VerificationApp';
import './styles.css';

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <P0VerificationApp />
    </StrictMode>,
  );
}
