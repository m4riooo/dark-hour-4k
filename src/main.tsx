import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App';
import { ErrorBoundary } from './components/ErrorBoundary';
import './styles.css';

const FONT_FACES = [
  '400 16px Anton',
  '500 16px "Chakra Petch"',
  '700 16px "Chakra Petch"',
  '700 italic 16px "Chakra Petch"',
  '400 16px Inter',
  '600 16px Inter',
  '800 16px Inter',
];

const FONT_TIMEOUT_MS = 1500;

/**
 * The HUD is drawn on <canvas>, which does not repaint when a webfont finishes
 * loading. Wait for the self-hosted faces (with a timeout so a slow/failed font
 * never blocks the app) before mounting React.
 */
async function waitForFonts(): Promise<void> {
  if (typeof document === 'undefined' || !document.fonts) return;

  const loaded = Promise.all(FONT_FACES.map((face) => document.fonts.load(face))).then(
    () => undefined
  );
  const timeout = new Promise<void>((resolve) => {
    window.setTimeout(resolve, FONT_TIMEOUT_MS);
  });

  await Promise.race([loaded.catch(() => undefined), timeout]);
}

const root = ReactDOM.createRoot(document.getElementById('root')!);

waitForFonts()
  .catch(() => undefined)
  .then(() => {
    root.render(
      <React.StrictMode>
        <ErrorBoundary>
          <App />
        </ErrorBoundary>
      </React.StrictMode>
    );
  });
