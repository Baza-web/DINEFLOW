import react from '@vitejs/plugin-react';
import { renderToStaticMarkup } from 'react-dom/server';
import { defineConfig } from 'vite';
import { PAGES } from './src/site/pages';

// Search engines and link previews need full addresses, so these exist only once SITE_URL is known.
const site = process.env.SITE_URL?.replace(/\/$/, '');
const share = (page: string) => (site ? `<link rel="canonical" href="${site}/${page}" /><meta property="og:url" content="${site}/${page}" /><meta property="og:image" content="${site}/share-${page}.jpg" /><meta name="twitter:card" content="summary_large_image" />` : '');

export default defineConfig({
  plugins: [react(), {
    name: 'public-pages', // see src/site/pages.tsx
    transformIndexHtml: { order: 'pre', handler: html => html.replace(/<!--page:(\w+)-->/, (_, name: string) => renderToStaticMarkup(PAGES[name])).replace(/<!--share:(\w+)-->/, (_, name: string) => share(name)) },
  }],
  build: { rollupOptions: { input: ['index.html', 'restaurants.html', 'hotels.html'] } },
});
