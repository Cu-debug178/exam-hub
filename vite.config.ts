import { createHash } from 'node:crypto';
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
        // Service Worker 缓存版本随 index.html 内容走：public/sw.js 是模板，
        // 产物里替换为构建哈希，发版即换 cache 名、activate 清旧缓存。
        // 模板缺失/占位符丢失时构建直接失败，避免上线一个永不更新的 SW。
        const swTemplate = readFileSync(join(process.cwd(), 'public/sw.js'), 'utf8');
        if (!swTemplate.includes('__EXAM_HUB_CACHE_VERSION__')) {
          throw new Error('public/sw.js missing __EXAM_HUB_CACHE_VERSION__ placeholder');
        }
        const indexHtml = readFileSync(join(dir, 'index.html'), 'utf8');
        const cacheVersion = createHash('sha256').update(indexHtml).digest('hex').slice(0, 12);
        writeFileSync(
          join(dir, 'sw.js'),
          swTemplate.replaceAll('__EXAM_HUB_CACHE_VERSION__', cacheVersion)
        );
      },
    },
    tailwindcss(),
    svelte(),
  ],
  build: {
    // 独立文档，主站不加载展厅的插画和交互，展厅也不启动学习同步。
    rolldownOptions: { input: ['index.html', 'gallery/index.html'] },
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
