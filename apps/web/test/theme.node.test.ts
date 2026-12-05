import { readdirSync, readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { parseThemeChoice, resolveTheme, THEME_BAR, THEME_STORAGE_KEY } from '../src/lib/theme.ts';

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

/** `--color-*` declarations of a CSS block, by name. */
function colours(block: string | undefined): Map<string, string> {
  return new Map(
    [...(block ?? '').matchAll(/--color-([a-z-]+):\s*([^;]+);/g)].map(([, name, value]) => [
      name ?? '',
      value?.trim() ?? '',
    ]),
  );
}

const css = read('src/styles.css');
const light = colours(/@theme \{([\s\S]*?)\n\}/.exec(css)?.[1]);
const dark = colours(/:root\[data-theme='dark'\] \{([\s\S]*?)\n {2}\}/.exec(css)?.[1]);

/** WCAG 2 relative luminance of a #rrggbb colour. */
function luminance(hex: string): number {
  const digits = /^#([0-9a-f]{6})$/i.exec(hex)?.[1];
  if (!digits) throw new Error(`not a #rrggbb colour: ${hex}`);
  const [r = 0, g = 0, b = 0] = [0, 2, 4].map((i) => {
    const c = parseInt(digits.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [hi = 0, lo = 0] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/**
 * Foreground, background and the contrast the pages need between them: 4.5 for text (WCAG AA),
 * 3 for hints in `faint`, for icons, the utilization meter and the focus ring.
 */
const PAIRS: [string, string, number][] = [
  ['ink', 'paper', 4.5],
  ['ink', 'surface', 4.5],
  ['ink', 'pale', 4.5],
  ['ink', 'brand-soft', 4.5],
  ['muted', 'paper', 4.5],
  ['muted', 'surface', 4.5],
  ['muted', 'pale', 4.5],
  ['faint', 'paper', 3],
  ['faint', 'surface', 3],
  ['brand', 'paper', 4.5],
  ['brand', 'surface', 4.5],
  ['brand', 'pale', 4.5],
  ['brand-deep', 'pale', 4.5],
  ['on-brand', 'brand', 4.5],
  ['on-brand', 'brand-deep', 4.5],
  ['warm-ink', 'surface', 4.5],
  ['warm-ink', 'warm-soft', 4.5],
  ['danger', 'surface', 4.5],
  ['danger', 'danger-soft', 4.5],
  ['on-danger', 'danger', 4.5],
  ['info', 'surface', 4.5],
  ['info', 'info-soft', 4.5],
  ['warm', 'surface', 3],
  ['brand', 'brand-soft', 3],
  ['focus', 'paper', 3],
  ['focus', 'surface', 3],
];

describe('colours', () => {
  it('gives every colour a dark value, and the brand Tsinghua purple', () => {
    expect(light.size).toBeGreaterThan(15);
    expect([...dark.keys()].sort()).toEqual([...light.keys()].sort());
    expect(light.get('brand')).toBe('#660874');
  });

  for (const [mode, palette] of [
    ['light', light],
    ['dark', dark],
  ] as const) {
    it(`keeps text and controls readable in ${mode} mode`, () => {
      const low = PAIRS.flatMap(([fg, bg, min]) => {
        const ratio = contrast(palette.get(fg) ?? '', palette.get(bg) ?? '');
        return ratio >= min ? [] : [`${fg} on ${bg}: ${ratio.toFixed(2)} < ${min}`];
      });
      expect(low).toEqual([]);
    });
  }

  it('keeps pages on the named colours', () => {
    // Raw colours would not follow dark mode. Two whites are meant: the QR code needs a white
    // background to scan, and the switch knob is white on either track.
    const raw =
      /(?<![\w-])(?:bg|text|border|ring|outline|fill|stroke|divide|accent|decoration|placeholder|from|via|to|shadow|caret)-(?:white|black|\[#[0-9a-f]{3,8}\]|(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3})(?![\w-])/gi;
    const root = new URL('../src/', import.meta.url);
    const found = readdirSync(root, { recursive: true, encoding: 'utf8' })
      .filter((file) => /\.tsx?$/.test(file))
      .sort()
      .flatMap((file) =>
        [...readFileSync(new URL(file, root), 'utf8').matchAll(raw)].map(
          ([match]) => `${file}: ${match}`,
        ),
      );
    expect(found).toEqual(['features/admin/rooms/detail.tsx: bg-white', 'ui/field.tsx: bg-white']);
  });
});

/** Runs public/theme.js against stand-ins for the browser. */
function prePaint(saved: string | null | Error, systemDark: boolean) {
  const attributes = new Map<string, string>();
  const bar = { content: '' };
  runInNewContext(read('public/theme.js'), {
    localStorage: {
      getItem: (key: string) => {
        if (saved instanceof Error) throw saved;
        return key === THEME_STORAGE_KEY ? saved : null;
      },
    },
    window: {
      matchMedia: (query: string) => ({
        matches: query === '(prefers-color-scheme: dark)' && systemDark,
      }),
    },
    document: {
      documentElement: {
        setAttribute: (name: string, value: string) => attributes.set(name, value),
      },
      querySelector: (selector: string) =>
        selector === 'meta[name="theme-color"]'
          ? { setAttribute: (_name: string, value: string) => (bar.content = value) }
          : null,
    },
  });
  return { theme: attributes.get('data-theme'), bar: bar.content };
}

describe('light or dark', () => {
  it('is applied before the first paint the way the app applies it later', () => {
    for (const saved of [null, 'system', 'light', 'dark', 'purple', new Error('denied')]) {
      for (const systemDark of [false, true]) {
        const theme = resolveTheme(
          parseThemeChoice(saved instanceof Error ? null : saved),
          systemDark,
        );
        expect(prePaint(saved, systemDark), `${String(saved)}, system dark ${systemDark}`).toEqual({
          theme,
          bar: THEME_BAR[theme],
        });
      }
    }
  });

  it('loads the pre-paint script ahead of the app', () => {
    const head = /<head>([\s\S]*)<\/head>/.exec(read('index.html'))?.[1] ?? '';
    // A classic script (no type="module", async or defer) runs before the page is drawn; the
    // build writes the public path relative to the deployment's base.
    expect(head).toContain('<script src="/theme.js"></script>');
    expect(head).toContain(`<meta name="theme-color" content="${THEME_BAR.light}" />`);
    // The toolbar matches the brand, and in dark mode the header (the surface colour).
    expect(THEME_BAR).toEqual({ light: light.get('brand'), dark: dark.get('surface') });
  });
});
