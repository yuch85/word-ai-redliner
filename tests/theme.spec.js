/** @jest-environment jsdom */

/**
 * Theme resolution (ui/theme.js): Settings → Appearance preference, Office
 * theme detection, and the data-theme attribute on the document root.
 */

const {
  normalizeThemePreference, isDarkColor, officeThemeIsDark, resolveTheme, applyTheme,
} = require('../src/taskpane/ui/theme.js');
const { defaultConfig, normalizeConfig } = require('../src/taskpane/app-state.js');

describe('theme preference', () => {
  test('normalizes unknown values to auto', () => {
    expect(normalizeThemePreference('dark')).toBe('dark');
    expect(normalizeThemePreference('light')).toBe('light');
    expect(normalizeThemePreference('auto')).toBe('auto');
    expect(normalizeThemePreference('neon')).toBe('auto');
    expect(normalizeThemePreference(undefined)).toBe('auto');
  });

  test('config defaults to auto and keeps only known saved values', () => {
    expect(defaultConfig().theme).toBe('auto');
    expect(normalizeConfig(defaultConfig(), { theme: 'dark' }).theme).toBe('dark');
    expect(normalizeConfig(defaultConfig(), { theme: 'purple' }).theme).toBe('auto');
    expect(normalizeConfig(defaultConfig(), { theme: 1 }).theme).toBe('auto');
  });
});

describe('Office theme detection', () => {
  test('classifies hex colors by luminance', () => {
    expect(isDarkColor('#FFFFFF')).toBe(false);
    expect(isDarkColor('#f3f3f3')).toBe(false);
    expect(isDarkColor('#262626')).toBe(true);
    expect(isDarkColor('#000')).toBe(true);
    expect(isDarkColor('#666666')).toBe(true);
    expect(isDarkColor('not a color')).toBeNull();
    expect(isDarkColor(null)).toBeNull();
  });

  test('reads the Office body background and tolerates missing hosts', () => {
    expect(officeThemeIsDark({ context: { officeTheme: { bodyBackgroundColor: '#1f1f1f' } } })).toBe(true);
    expect(officeThemeIsDark({ context: { officeTheme: { bodyBackgroundColor: '#ffffff' } } })).toBe(false);
    expect(officeThemeIsDark({ context: {} })).toBeNull();
    expect(officeThemeIsDark(undefined)).toBeNull();
    const throwing = { get context() { throw new Error('not ready'); } };
    expect(officeThemeIsDark(throwing)).toBeNull();
  });
});

describe('resolveTheme / applyTheme', () => {
  test('explicit preferences win over the Office theme', () => {
    expect(resolveTheme('light', { officeDark: true })).toBe('light');
    expect(resolveTheme('dark', { officeDark: false })).toBe('dark');
  });

  test('auto follows Office first, then the OS preference', () => {
    expect(resolveTheme('auto', { officeDark: true, systemDark: false })).toBe('dark');
    expect(resolveTheme('auto', { officeDark: false, systemDark: true })).toBe('light');
    expect(resolveTheme('auto', { officeDark: null, systemDark: true })).toBe('dark');
    expect(resolveTheme('auto', { officeDark: null })).toBe('light');
  });

  test('sets data-theme on the root element', () => {
    const root = document.documentElement;
    const darkOffice = { context: { officeTheme: { bodyBackgroundColor: '#202020' } } };
    expect(applyTheme('auto', { root, office: darkOffice, matchMedia: undefined })).toBe('dark');
    expect(root.getAttribute('data-theme')).toBe('dark');
    expect(applyTheme('light', { root, office: darkOffice, matchMedia: undefined })).toBe('light');
    expect(root.getAttribute('data-theme')).toBe('light');
  });

  test('auto without an Office theme tracks OS color-scheme changes', () => {
    const root = document.documentElement;
    const listeners = [];
    let dark = true;
    const addEventListener = jest.fn((type, fn) => listeners.push(fn));
    const matchMedia = jest.fn(() => ({ matches: dark, addEventListener }));

    expect(applyTheme('auto', { root, office: undefined, matchMedia })).toBe('dark');
    applyTheme('auto', { root, office: undefined, matchMedia });
    expect(addEventListener).toHaveBeenCalledTimes(1);

    dark = false;
    listeners.forEach((fn) => fn());
    expect(root.getAttribute('data-theme')).toBe('light');

    // A pinned preference ignores later OS changes.
    applyTheme('dark', { root, office: undefined, matchMedia });
    listeners.forEach((fn) => fn());
    expect(root.getAttribute('data-theme')).toBe('dark');
  });

  test('a throwing matchMedia falls back to light', () => {
    const root = document.documentElement;
    const matchMedia = () => { throw new Error('unsupported'); };
    expect(applyTheme('auto', { root, office: undefined, matchMedia })).toBe('light');
  });
});
