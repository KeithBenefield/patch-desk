export type GlassPaletteId = 'aurora' | 'ocean' | 'sunset' | 'forest' | 'slate' | 'colorblind';

export type GlassPaletteTokens = {
  textPrimary: string;
  textSecondary: string;
  textMuted: string;
  shadowSm: string;
  shadowGlass: string;
  ambient: string;
};

export type GlassPaletteDef = {
  id: GlassPaletteId;
  label: string;
  suggestedAccent: string;
  light: GlassPaletteTokens;
  dark: GlassPaletteTokens;
};

export const GLASS_PALETTES: Record<GlassPaletteId, GlassPaletteDef> = {
  aurora: {
    id: 'aurora',
    label: 'Default',
    suggestedAccent: '#6366f1',
    light: {
      textPrimary: '#1e1b4b',
      textSecondary: '#4338ca',
      textMuted: '#6366a0',
      shadowSm: '0 4px 24px rgba(99, 102, 241, 0.08)',
      shadowGlass:
        '0 8px 40px rgba(99, 102, 241, 0.12), inset 0 1px 0 rgba(255, 255, 255, 0.6)',
      ambient: `
        radial-gradient(ellipse 90% 70% at 8% 12%, rgba(147, 197, 253, 0.45), transparent 55%),
        radial-gradient(ellipse 80% 60% at 92% 18%, rgba(251, 207, 232, 0.38), transparent 50%),
        radial-gradient(ellipse 70% 55% at 72% 88%, rgba(199, 210, 254, 0.42), transparent 52%),
        linear-gradient(155deg, #eef2ff 0%, #fdf4ff 42%, #f0fdfa 100%)
      `,
    },
    dark: {
      textPrimary: '#f1f5f9',
      textSecondary: '#c7d2fe',
      textMuted: '#94a3b8',
      shadowSm: '0 4px 28px rgba(0, 0, 0, 0.35)',
      shadowGlass:
        '0 12px 48px rgba(0, 0, 0, 0.4), inset 0 1px 0 rgba(255, 255, 255, 0.08)',
      ambient: `
        radial-gradient(ellipse 85% 65% at 12% 15%, rgba(79, 70, 229, 0.35), transparent 55%),
        radial-gradient(ellipse 75% 55% at 88% 22%, rgba(236, 72, 153, 0.22), transparent 50%),
        radial-gradient(ellipse 70% 50% at 65% 85%, rgba(14, 165, 233, 0.2), transparent 52%),
        linear-gradient(160deg, #0f172a 0%, #1e1b4b 45%, #0c4a6e 100%)
      `,
    },
  },
  ocean: {
    id: 'ocean',
    label: 'Ocean',
    suggestedAccent: '#0ea5e9',
    light: {
      textPrimary: '#0c4a6e',
      textSecondary: '#0369a1',
      textMuted: '#64748b',
      shadowSm: '0 4px 24px rgba(14, 165, 233, 0.1)',
      shadowGlass:
        '0 8px 40px rgba(14, 165, 233, 0.14), inset 0 1px 0 rgba(255, 255, 255, 0.6)',
      ambient: `
        radial-gradient(ellipse 88% 68% at 10% 14%, rgba(125, 211, 252, 0.5), transparent 55%),
        radial-gradient(ellipse 78% 58% at 90% 20%, rgba(94, 234, 212, 0.35), transparent 50%),
        linear-gradient(155deg, #e0f2fe 0%, #ecfeff 45%, #f0fdfa 100%)
      `,
    },
    dark: {
      textPrimary: '#f0f9ff',
      textSecondary: '#7dd3fc',
      textMuted: '#94a3b8',
      shadowSm: '0 4px 28px rgba(0, 0, 0, 0.35)',
      shadowGlass:
        '0 12px 48px rgba(2, 132, 199, 0.25), inset 0 1px 0 rgba(255, 255, 255, 0.08)',
      ambient: `
        radial-gradient(ellipse 85% 65% at 14% 16%, rgba(2, 132, 199, 0.38), transparent 55%),
        linear-gradient(160deg, #0c1929 0%, #0c4a6e 48%, #134e4a 100%)
      `,
    },
  },
  sunset: {
    id: 'sunset',
    label: 'Sunset',
    suggestedAccent: '#f59e0b',
    light: {
      textPrimary: '#431407',
      textSecondary: '#c2410c',
      textMuted: '#78716c',
      shadowSm: '0 4px 24px rgba(245, 158, 11, 0.1)',
      shadowGlass:
        '0 8px 40px rgba(251, 146, 60, 0.14), inset 0 1px 0 rgba(255, 255, 255, 0.6)',
      ambient: `
        radial-gradient(ellipse 90% 70% at 8% 12%, rgba(254, 215, 170, 0.55), transparent 55%),
        linear-gradient(155deg, #fff7ed 0%, #fff1f2 42%, #fef3c7 100%)
      `,
    },
    dark: {
      textPrimary: '#fff7ed',
      textSecondary: '#fdba74',
      textMuted: '#a8a29e',
      shadowSm: '0 4px 28px rgba(0, 0, 0, 0.35)',
      shadowGlass:
        '0 12px 48px rgba(180, 83, 9, 0.3), inset 0 1px 0 rgba(255, 255, 255, 0.08)',
      ambient: `
        radial-gradient(ellipse 85% 65% at 12% 15%, rgba(234, 88, 12, 0.32), transparent 55%),
        linear-gradient(160deg, #1c1917 0%, #431407 45%, #78350f 100%)
      `,
    },
  },
  forest: {
    id: 'forest',
    label: 'Forest',
    suggestedAccent: '#14b8a6',
    light: {
      textPrimary: '#14532d',
      textSecondary: '#166534',
      textMuted: '#4d7c0f',
      shadowSm: '0 4px 24px rgba(20, 184, 166, 0.1)',
      shadowGlass:
        '0 8px 40px rgba(34, 197, 94, 0.12), inset 0 1px 0 rgba(255, 255, 255, 0.6)',
      ambient: `
        radial-gradient(ellipse 90% 70% at 8% 12%, rgba(167, 243, 208, 0.45), transparent 55%),
        linear-gradient(155deg, #ecfdf5 0%, #f7fee7 42%, #f0fdf4 100%)
      `,
    },
    dark: {
      textPrimary: '#ecfdf5',
      textSecondary: '#6ee7b7',
      textMuted: '#86efac',
      shadowSm: '0 4px 28px rgba(0, 0, 0, 0.35)',
      shadowGlass:
        '0 12px 48px rgba(6, 78, 59, 0.35), inset 0 1px 0 rgba(255, 255, 255, 0.08)',
      ambient: `
        radial-gradient(ellipse 85% 65% at 12% 15%, rgba(16, 185, 129, 0.3), transparent 55%),
        linear-gradient(160deg, #0f1a14 0%, #14532d 45%, #134e4a 100%)
      `,
    },
  },
  slate: {
    id: 'slate',
    label: 'Slate',
    suggestedAccent: '#64748b',
    light: {
      textPrimary: '#0f172a',
      textSecondary: '#475569',
      textMuted: '#64748b',
      shadowSm: '0 4px 24px rgba(15, 23, 42, 0.06)',
      shadowGlass:
        '0 8px 40px rgba(15, 23, 42, 0.08), inset 0 1px 0 rgba(255, 255, 255, 0.65)',
      ambient: `
        radial-gradient(ellipse 90% 70% at 8% 12%, rgba(203, 213, 225, 0.5), transparent 55%),
        linear-gradient(155deg, #f8fafc 0%, #f1f5f9 45%, #e2e8f0 100%)
      `,
    },
    dark: {
      textPrimary: '#f8fafc',
      textSecondary: '#cbd5e1',
      textMuted: '#94a3b8',
      shadowSm: '0 4px 28px rgba(0, 0, 0, 0.35)',
      shadowGlass:
        '0 12px 48px rgba(0, 0, 0, 0.45), inset 0 1px 0 rgba(255, 255, 255, 0.06)',
      ambient: `
        radial-gradient(ellipse 85% 65% at 12% 15%, rgba(71, 85, 105, 0.35), transparent 55%),
        linear-gradient(160deg, #0f172a 0%, #1e293b 48%, #334155 100%)
      `,
    },
  },
  colorblind: {
    id: 'colorblind',
    label: 'Color-safe',
    suggestedAccent: '#0072b2',
    light: {
      textPrimary: '#1a1a1a',
      textSecondary: '#0072b2',
      textMuted: '#4d4d4d',
      shadowSm: '0 4px 24px rgba(0, 114, 178, 0.1)',
      shadowGlass:
        '0 8px 40px rgba(0, 114, 178, 0.12), inset 0 1px 0 rgba(255, 255, 255, 0.6)',
      ambient: `
        radial-gradient(ellipse 88% 68% at 10% 14%, rgba(86, 180, 233, 0.42), transparent 55%),
        linear-gradient(155deg, #f5f9fc 0%, #fff8eb 42%, #f0faf6 100%)
      `,
    },
    dark: {
      textPrimary: '#f5f5f5',
      textSecondary: '#56b4e9',
      textMuted: '#b0b0b0',
      shadowSm: '0 4px 28px rgba(0, 0, 0, 0.35)',
      shadowGlass:
        '0 12px 48px rgba(0, 114, 178, 0.28), inset 0 1px 0 rgba(255, 255, 255, 0.08)',
      ambient: `
        radial-gradient(ellipse 85% 65% at 12% 15%, rgba(0, 114, 178, 0.38), transparent 55%),
        linear-gradient(160deg, #141820 0%, #1a2a3a 45%, #142820 100%)
      `,
    },
  },
};

export function isGlassPaletteId(value: unknown): value is GlassPaletteId {
  return typeof value === 'string' && value in GLASS_PALETTES;
}
