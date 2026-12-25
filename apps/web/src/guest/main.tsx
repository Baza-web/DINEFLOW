import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/montserrat';
import '@fontsource-variable/cormorant-garamond';
import { Guard, Toasts } from '../ui/ui';
import { Guest } from './Guest';
import '../styles.css';

// The code is after the # so that it stays out of server logs.
const code = () => location.hash.slice(1).toUpperCase();
const root = createRoot(document.getElementById('root')!);
const show = () => root.render(<StrictMode><Guard key={code()}><Guest code={code()} /></Guard><Toasts /></StrictMode>);
window.addEventListener('hashchange', show);
show();
