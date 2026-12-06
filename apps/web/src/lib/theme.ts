import type { ThemePreference } from '@harness/shared';

const STORAGE_KEY = 'harness.theme';

export function resolveTheme(pref: ThemePreference): 'dark' | 'light' {
  if (pref === 'dark' || pref === 'light') return pref;
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

/** Applies the ui.theme setting and caches it for /theme-init.js on the next load. */
export function applyTheme(pref: ThemePreference): void {
  document.documentElement.dataset.theme = resolveTheme(pref);
  try {
    localStorage.setItem(STORAGE_KEY, pref);
  } catch {
    // storage may be unavailable
  }
}

export function storedTheme(): ThemePreference {
  try {
    const v = localStorage.getItem(STORAGE_KEY);
    if (v === 'dark' || v === 'light' || v === 'system') return v;
  } catch {
    // ignore
  }
  return 'system';
}
