import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { installMotion } from './lib/motion';
import { rpc } from './lib/rpc';
import { bootEngineConnection, useApp } from './store/app';
import './styles.css';

installMotion();
bootEngineConnection();

// End-to-end test hook: only present when the main process starts the window with ?e2e=1 (ALIEN_E2E=1).
if (new URLSearchParams(window.location.search).get('e2e') === '1') {
  (window as unknown as { __alienTest: unknown }).__alienTest = { rpc, state: () => useApp.getState() };
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
