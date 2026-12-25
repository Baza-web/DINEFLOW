import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/montserrat';
import '@fontsource-variable/cormorant-garamond';
import App from './App';
import './styles.css';

if (import.meta.env.PROD) void navigator.serviceWorker?.register('/sw.js').catch(() => { /* the app then needs internet to open */ });
createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
