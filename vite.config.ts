import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
        if (!dir) return;
        rmSync(join(dir, 'videos/parts'), { recursive: true, force: true });
        // 纵深防御：密钥隐藏题库只打包进 Worker，构建产物里绝不留静态副本或目录项。
        // verify:banks 已拦截 public/ 误放，这里再兜底剔除 dist（防绕过校验直接 vite build）。
        const priv = JSON.parse(
          readFileSync(join(process.cwd(), 'src/worker/private-banks/catalog.json'), 'utf8')
        ) as { subjects: { id: string; banks: { id: string }[] }[] };
        const privSubjects = new Set(priv.subjects.map((s) => s.id));
        const privBanks = new Set(priv.subjects.flatMap((s) => s.banks.map((b) => b.id)));
        for (const bankId of privBanks) {
          rmSync(join(dir, 'banks', `${bankId}.json`), { force: true });
        }
        const catalogPath = join(dir, 'banks/catalog.json');
        if (existsSync(catalogPath)) {
          const catalog = JSON.parse(readFileSync(catalogPath, 'utf8')) as {
            subjects: { id: string; banks: { id: string }[] }[];
          };
          const before = JSON.stringify(catalog);
          catalog.subjects = catalog.subjects
            .filter((s) => !privSubjects.has(s.id))
            .map((s) => ({ ...s, banks: s.banks.filter((b) => !privBanks.has(b.id)) }));
          if (JSON.stringify(catalog) !== before) {
            writeFileSync(catalogPath, JSON.stringify(catalog, null, 2) + '\n');
          }
        }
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
