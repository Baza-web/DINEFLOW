import react from '@vitejs/plugin-react';
import { renderToStaticMarkup } from 'react-dom/server';
import { defineConfig } from 'vite';
import { PAGES } from './src/site/pages';

export default defineConfig({
  plugins: [react(), {
    name: 'public-pages', // see src/site/pages.tsx
    transformIndexHtml: { order: 'pre', handler: html => html.replace(/<!--page:(\w+)-->/, (_, name: string) => renderToStaticMarkup(PAGES[name])) },
  }],
  build: { rollupOptions: { input: ['index.html', 'restaurants.html', 'hotels.html'] } },
});
