import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';

/** @type {import('@sveltejs/vite-plugin-svelte').SvelteConfig} */
export default {
  // Match the production build without writing bundled config files into shared node_modules.
  preprocess: vitePreprocess({ style: { configLoader: 'native' } }),
};
