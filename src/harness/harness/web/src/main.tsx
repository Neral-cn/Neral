import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/base.css';
import './styles/workbench.css';
import './styles/app.css';
import './styles/motion.css';
import { App } from './App';
import { ToastProvider } from './components/ui';
import { RuntimeProvider } from './state/runtime';
import { SessionProvider } from './state/session';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <SessionProvider>
      <RuntimeProvider>
        <ToastProvider>
          <App />
        </ToastProvider>
      </RuntimeProvider>
    </SessionProvider>
  </StrictMode>,
);
