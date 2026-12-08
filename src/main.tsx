import './i18n';
import { createRoot } from 'react-dom/client'
import App from './App.tsx'
import './index.css'

// After a new deployment, a page that was already open asks for code files
// that no longer exist (each build renames them): reload once to get the new
// version. Not more than once a minute, so a real outage can't loop.
window.addEventListener('vite:preloadError', () => {
  const RELOADED_AT = 'reloadedForNewVersionAt';
  let last = 0;
  try { last = Number(sessionStorage.getItem(RELOADED_AT) || 0); } catch { /* storage unavailable */ }
  if (Date.now() - last < 60_000) return;
  try { sessionStorage.setItem(RELOADED_AT, String(Date.now())); } catch { /* storage unavailable */ }
  window.location.reload();
});

createRoot(document.getElementById("root")!).render(<App />);
