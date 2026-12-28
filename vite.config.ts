import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { assembleGuideVideos } from './scripts/assemble-guide-videos.mjs';

/**
 * Vite configuration for the Svelte 5 + Tailwind CSS v4 SPA client.
 * Outputs static assets to `dist/client` so Cloudflare Workers Static Assets
 * (configured in `wrangler.jsonc`) serves the client directly at zero Worker cost.
 */
export default defineConfig({
  // Web 产物不解析原生 SDK，App 使用独立的 vite.app.config.ts。
  define: { 'import.meta.env.WEB_ONLY': 'true' },
  plugins: [
    {
      name: 'guide-videos',
      // 开发和构建都要在解析 Guide 的静态资源引用之前组装视频。
      buildStart() { assembleGuideVideos(); },
      // Vite 会复制整个 public。只在写出产物后移除分片副本，保留封面和源文件。
      writeBundle({ dir }) {
        if (dir) rmSync(join(dir, 'videos/parts'), { recursive: true, force: true });
      },
    },
    tailwindcss(),
    svelte(),
  ],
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
