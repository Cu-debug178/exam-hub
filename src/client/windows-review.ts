import { mount } from 'svelte';
import './app.css';
import Review from './components/windows/Review.svelte';
import { isWindowsApp } from './lib/platform-adapter';

const target = document.getElementById('app')!;
if (isWindowsApp()) {
  mount(Review, { target });
} else {
  target.textContent = '只读复习窗口仅在 Windows 应用中可用。';
}
