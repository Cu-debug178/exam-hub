import './android-quiz.css';

declare global {
  interface Window {
    __examhubAndroid?: { active: boolean; ime: boolean; saver: boolean };
    __examhubVolumeKey?: (direction: 'up' | 'down') => boolean;
  }
}

interface QuizControls {
  setPaused: (paused: boolean) => void;
  canUseVolume: () => boolean;
  turnPage: (up: boolean) => void;
}

// Android WebView 可能在 compositionstart 后先发一个没有 isComposing 的键盘事件。
// 不阻止输入法自身的默认行为，只隔离应用快捷键。
const composing = new WeakSet<EventTarget>();
export function isAndroidComposition(event: Event): boolean {
  return !!event.target && (composing.has(event.target) ||
    (event instanceof InputEvent && event.isComposing));
}

export function mountAndroidQuiz(controls: QuizControls) {
  const root = document.documentElement;
  const viewport = window.visualViewport;
  const originalMotion = root.dataset.motion;
  let frame = 0;
  let paused = false;
  const inactive = () => document.hidden || window.__examhubAndroid?.active === false;

  // Activity 已经消耗 IME 安全区。只检查实际可见矩形，不再扣一次键盘高度。
  function revealInput() {
    frame = 0;
    const input = document.activeElement;
    if (paused || !(input instanceof HTMLElement) || !input.matches('.drill-stage :is(.blank-input, .essay-input)')) return;
    const topbar = document.querySelector('.quiz-topbar');
    const bottomBar = document.querySelector('.drill-bottombar');
    const offset = viewport?.offsetTop ?? 0;
    const bottom = offset + (viewport?.height ?? window.innerHeight);
    const topEdge = topbar && getComputedStyle(topbar).position === 'sticky'
      ? Math.max(offset, topbar.getBoundingClientRect().bottom) + 8 : offset + 8;
    const bottomEdge = bottomBar && getComputedStyle(bottomBar).position === 'sticky'
      ? Math.min(bottom, bottomBar.getBoundingClientRect().top) - 8 : bottom - 8;
    const rect = input.getBoundingClientRect();
    const dy = rect.top < topEdge ? rect.top - topEdge : Math.max(0, rect.bottom - bottomEdge);
    if (Math.abs(dy) >= 1) window.scrollBy({ top: dy, behavior: 'instant' });
  }

  function scheduleReveal() {
    if (!paused && !frame && document.activeElement?.matches('.blank-input, .essay-input')) {
      frame = requestAnimationFrame(revealInput);
    }
  }

  function restoreMotion() {
    if (originalMotion === undefined) delete root.dataset.motion;
    else root.dataset.motion = originalMotion;
  }

  function syncState() {
    const state = window.__examhubAndroid;
    paused = inactive();
    controls.setPaused(paused);
    if (state?.saver || paused) root.dataset.motion = 'reduce';
    else restoreMotion();
    if (paused) {
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
    } else scheduleReveal();
  }

  function volume(direction: 'up' | 'down') {
    if (inactive() || !controls.canUseVolume() || (direction !== 'up' && direction !== 'down')) return false;
    const focus = document.activeElement;
    if (window.__examhubAndroid?.ime || (focus instanceof HTMLElement &&
      (focus.matches('input, textarea, select') || focus.isContentEditable))) return false;
    controls.turnPage(direction === 'up');
    return true;
  }

  const events = new AbortController();
  const { signal } = events;
  root.setAttribute('data-android-quiz', '');
  window.__examhubVolumeKey = volume;
  window.addEventListener('examhub-android', syncState, { signal });
  document.addEventListener('visibilitychange', syncState, { signal });
  window.addEventListener('resize', scheduleReveal, { signal });
  viewport?.addEventListener('resize', scheduleReveal, { signal });
  document.addEventListener('focusin', scheduleReveal, { signal });
  document.addEventListener('compositionstart', e => {
    if (e.target instanceof HTMLInputElement && e.target.matches('.blank-input')) composing.add(e.target);
  }, { signal, capture: true });
  const end = (e: Event) => { if (e.target) composing.delete(e.target); };
  document.addEventListener('compositionend', end, { signal, capture: true });
  document.addEventListener('focusout', end, { signal, capture: true });
  syncState();

  return () => {
    events.abort();
    if (frame) cancelAnimationFrame(frame);
    if (window.__examhubVolumeKey === volume) delete window.__examhubVolumeKey;
    root.removeAttribute('data-android-quiz');
    restoreMotion();
  };
}
