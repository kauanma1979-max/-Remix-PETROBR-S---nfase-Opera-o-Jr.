import {StrictMode} from 'react';
import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import {AuthProvider} from './contexts/AuthContext.tsx';
import {SyncAutomationProvider} from './contexts/SyncAutomationContext.tsx';
import './index.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AuthProvider>
      <SyncAutomationProvider>
        <App />
      </SyncAutomationProvider>
    </AuthProvider>
  </StrictMode>,
);
