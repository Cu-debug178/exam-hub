import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';

const emptyGuideVideo = '\0app:empty-guide-video';

export default defineConfig({
  base: './',
  // 题库和配图随包提供，离线首次启动也能访问 banks/。
  publicDir: 'public',
  cacheDir: 'src-tauri/target/vite',
  plugins: [
    {
      name: 'app-omit-guide-videos',
      enforce: 'pre',
      // Guide 静态导入 MP4，空地址让它只显示图文。即使已构建过 Web，也不打包生成的视频。
      resolveId(source) {
        if (source.includes('assets-src/videos/generated/guide-') && source.endsWith('.mp4')) {
          return emptyGuideVideo;
        }
      },
      load(id) {
        if (id === emptyGuideVideo) return 'export default "";';
      },
      writeBundle({ dir }) {
        // Vite 会复制整个 public，需一并剔除用于组装视频的 Base64 分片。
        if (dir) rmSync(join(dir, 'videos/parts'), { recursive: true, force: true });
      },
    },
    tailwindcss(),
    svelte(),
  ],
  build: {
    outDir: 'dist-app',
    emptyOutDir: true,
  },
  server: {
    // Android 真机调试时由 Tauri 指定开发机地址，平时仅监听本机。
    host: process.env.TAURI_DEV_HOST || 'localhost',
    port: 1420,
    strictPort: true,
    watch: { ignored: ['**/src-tauri/**'] },
  },
});
