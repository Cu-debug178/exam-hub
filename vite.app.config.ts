import { copyFileSync, cpSync } from 'node:fs';
import { copyAppBanks } from './scripts/app-public-banks.mjs';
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
        if (!dir) throw new Error('缺少 App 输出目录');
        copyAppBanks(dir);
        cpSync('public/images', join(dir, 'images'), { recursive: true });
        copyFileSync('public/history-atlas.html', join(dir, 'history-atlas.html'));
      },
    },
    tailwindcss(),
    svelte(),
  ],
  build: {
    // 复习窗口独立入口，不能触发 main.ts 的登录、草稿恢复或后台更新。
    rollupOptions: { input: ['index.html', 'windows-review.html'] },
    // 只交付明确引用的静态资源，不能将整个 public 复制后再删除个别文件。
    copyPublicDir: false,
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
