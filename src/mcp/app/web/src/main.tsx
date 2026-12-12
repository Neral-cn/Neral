import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/base.css';
import './styles/workbench.css';
import './styles/app.css';
import './styles/downloads.css';
import { App } from './App';
import { DownloadsMenu } from './components/DownloadsMenu';
import { ToastProvider } from './components/ui';
import { DownloadsProvider } from './state/downloads';
import { initMotion } from './state/motion';
import { SettingsProvider } from './state/settings';
import { SessionProvider } from './state/session';

// 先落根元素动效属性，再渲染界面：减少动效时首帧就是最终外观。
initMotion();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <SettingsProvider>
    <SessionProvider>
      <ToastProvider>
        <DownloadsProvider>
          <App />
          <DownloadsMenu />
        </DownloadsProvider>
      </ToastProvider>
    </SessionProvider>
    </SettingsProvider>
  </StrictMode>,
);
