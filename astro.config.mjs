import { defineConfig } from 'astro/config';
import tailwindcss from '@tailwindcss/vite';
import sitemap from '@astrojs/sitemap';

const site = process.env.SITE_URL || process.env.PUBLIC_SITE_URL || 'https://www.kestrelstudios.uk';

export default defineConfig({
  site,
  integrations: [sitemap({ filter: (page) => new URL(page).pathname !== '/guides/farm-open-day/' })],
  build: {
    inlineStylesheets: 'always',
  },
  vite: {
    plugins: [tailwindcss()],
    // Astro 7 uses Lightning CSS; retain prefixes for supported browsers.
    build: { cssTarget: ['chrome111', 'edge111', 'firefox114', 'safari16.4', 'ios16.4'] },
  },
  output: 'static',
});
