import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';

/**
 * Vite configuration for the Svelte 5 + Tailwind CSS v4 SPA client.
 * Outputs static assets to `dist/client` so Cloudflare Workers Static Assets
 * (configured in `wrangler.jsonc`) serves the client directly at zero Worker cost.
 */
export default defineConfig({
  plugins: [tailwindcss(), svelte()],
  build: {
    outDir: 'dist/client',
    emptyOutDir: true,
  },
  server: {
    proxy: {
      // Forward API requests during local Vite dev to a running `wrangler dev` instance.
      '/api': {
        target: 'http://127.0.0.1:8787',
        changeOrigin: true,
      },
    },
  },
});
