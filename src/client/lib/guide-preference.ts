export const GUIDE_DISMISSED_STORAGE_KEY = 'exam_hub_v2_guide_dismissed';

export function shouldAutoShowGuide(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(GUIDE_DISMISSED_STORAGE_KEY) !== '1';
  } catch {
    return false;
  }
}
