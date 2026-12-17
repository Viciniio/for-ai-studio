import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import ErrorBoundary from './components/ErrorBoundary.tsx';
import './index.css';

declare global {
  interface Window {
    __c5Mounted?: boolean;
  }
}

const rootEl = document.getElementById('root');
if (rootEl) {
  window.__c5Mounted = true;
  try {
    sessionStorage.removeItem('c5_boot_retry_ts');
  } catch {
    // ignore restricted storage
  }
  createRoot(rootEl).render(
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  );
}
