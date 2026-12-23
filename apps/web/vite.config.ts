import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import react from '@vitejs/plugin-react';
import { renderToStaticMarkup } from 'react-dom/server';
import { defineConfig } from 'vite';
import { PAGES } from './src/site/pages';

// Without it the finished site would look for the API on the visitor's own computer.
const apiUrl = process.env.VITE_API_URL?.trim();
if (process.env.NODE_ENV === 'production' && !/^https?:\/\/[^/]+\/?$/.test(apiUrl ?? '')) throw new Error('Set VITE_API_URL to the address of the API, such as https://api.example.com');

// Search engines and link previews need full addresses, so these exist only once SITE_URL is known.
const site = process.env.SITE_URL?.replace(/\/$/, '');
const share = (page: string) => (site ? `<link rel="canonical" href="${site}/${page}" /><meta property="og:url" content="${site}/${page}" /><meta property="og:image" content="${site}/share-${page}.jpg" /><meta name="twitter:card" content="summary_large_image" />` : '');

export default defineConfig({
  plugins: [react(), {
    name: 'public-pages', // see src/site/pages.tsx
    transformIndexHtml: { order: 'pre', handler: html => html.replace(/<!--page:(\w+)-->/, (_, name: string) => renderToStaticMarkup(PAGES[name])).replace(/<!--share:(\w+)-->/, (_, name: string) => share(name)) },
  }, {
    // Lets the app open without internet: the service worker is given the list of files it needs.
    name: 'offline-files', apply: 'build',
    writeBundle(options, bundle) {
      const page = readFileSync(`${options.dir}/index.html`, 'utf8');
      const files = Object.keys(bundle).filter(f => f.endsWith('.woff2') || page.includes(`/${f}"`)).map(f => `/${f}`).concat('/favicon.svg', '/manifest.webmanifest', '/icon-192.png');
      const version = createHash('sha256').update(page + files.join()).digest('hex').slice(0, 12);
      writeFileSync(`${options.dir}/sw.js`, readFileSync('src/sw.js', 'utf8').replace("'VERSION'", `'${version}'`).replace('/* FILES */', files.map(f => `'${f}'`).join(', ')));
    },
  }],
  build: { rollupOptions: { input: ['index.html', 'restaurants.html', 'hotels.html', 'order.html'] } },
});
