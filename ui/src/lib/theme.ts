import { writable, get } from 'svelte/store';
import { GLASS_PALETTES, isGlassPaletteId, type GlassPaletteId } from './glassPalettes';

export type ThemePreference = 'light' | 'dark' | 'system';
export type DesignPreset = 'classic' | 'liquid-glass';

export type AppearanceSettings = {
  theme: ThemePreference;
  design: DesignPreset;
  accent: string;
  glassPalette: GlassPaletteId;
};

const STORAGE_KEY = 'securityDesk.appearance';

const DEFAULTS: AppearanceSettings = {
  theme: 'system',
  design: 'liquid-glass',
  accent: '#6366f1',
  glassPalette: 'aurora',
};

export const currentTheme = writable<ThemePreference>(DEFAULTS.theme);
export const designPreset = writable<DesignPreset>(DEFAULTS.design);
export const accentColor = writable(DEFAULTS.accent);
export const glassPalette = writable<GlassPaletteId>(DEFAULTS.glassPalette);

function systemDark(): boolean {
  return typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches;
}

function effectiveTheme(pref: ThemePreference): 'light' | 'dark' {
  if (pref === 'system') return systemDark() ? 'dark' : 'light';
  return pref;
}

function readSaved(): AppearanceSettings {
  if (typeof localStorage === 'undefined') return { ...DEFAULTS };
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULTS };
    const parsed = JSON.parse(raw) as Partial<AppearanceSettings>;
    const merged = { ...DEFAULTS, ...parsed };
    if (!isGlassPaletteId(merged.glassPalette)) merged.glassPalette = DEFAULTS.glassPalette;
    return merged;
  } catch {
    return { ...DEFAULTS };
  }
}

function persist() {
  const settings: AppearanceSettings = {
    theme: get(currentTheme),
    design: get(designPreset),
    accent: get(accentColor),
    glassPalette: get(glassPalette),
  };
  localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
}

export function applyDomAppearance() {
  if (typeof document === 'undefined') return;
  const theme = effectiveTheme(get(currentTheme));
  const design = get(designPreset);
  const accent = get(accentColor);
  const paletteId = get(glassPalette);
  const palette = GLASS_PALETTES[paletteId];
  const tokens = theme === 'dark' ? palette.dark : palette.light;

  const root = document.documentElement;
  root.classList.toggle('dark', theme === 'dark');
  root.classList.toggle('light', theme === 'light');
  root.classList.toggle('design-liquid-glass', design === 'liquid-glass');
  root.classList.toggle('design-classic', design === 'classic');
  root.style.setProperty('--color-accent', accent);
  root.style.setProperty('--glass-text-primary', tokens.textPrimary);
  root.style.setProperty('--glass-text-secondary', tokens.textSecondary);
  root.style.setProperty('--glass-text-muted', tokens.textMuted);
  root.style.setProperty('--glass-ambient-bg', tokens.ambient);
  root.style.setProperty('--shadow-sm', tokens.shadowSm);
  root.style.setProperty('--shadow-glass', tokens.shadowGlass);
}

export function applyAppearance(partial: Partial<AppearanceSettings>) {
  if (partial.theme) currentTheme.set(partial.theme);
  if (partial.design) designPreset.set(partial.design);
  if (partial.accent) accentColor.set(partial.accent);
  if (partial.glassPalette) glassPalette.set(partial.glassPalette);
  persist();
  applyDomAppearance();
}

let initialized = false;

export function initTheme() {
  if (initialized || typeof window === 'undefined') return;
  initialized = true;
  const saved = readSaved();
  currentTheme.set(saved.theme);
  designPreset.set(saved.design);
  accentColor.set(saved.accent);
  glassPalette.set(saved.glassPalette);
  applyDomAppearance();
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if (get(currentTheme) === 'system') applyDomAppearance();
  });
}
