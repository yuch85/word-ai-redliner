/**
 * Theme Module
 *
 * Resolves the taskpane color theme from Settings → Appearance. "auto"
 * follows the Office theme when the host reports one (Word's dark and black
 * themes), and otherwise the OS color scheme, tracked live. "light" and
 * "dark" pin the theme. The stylesheet keys only on data-theme="dark", so
 * the attribute is always set explicitly.
 *
 * @module ui/theme
 */

export const THEME_PREFERENCES = Object.freeze(['auto', 'light', 'dark']);

/**
 * @param {unknown} value
 * @returns {'auto'|'light'|'dark'}
 */
export function normalizeThemePreference(value) {
    return THEME_PREFERENCES.includes(value) ? value : 'auto';
}

/**
 * Parses a #rgb / #rrggbb color and reports whether it is dark (relative
 * luminance below the midpoint). Returns null for anything unparseable.
 *
 * @param {unknown} color
 * @returns {boolean|null}
 */
export function isDarkColor(color) {
    if (typeof color !== 'string') return null;
    let hex = color.trim().replace(/^#/, '');
    if (/^[0-9a-f]{3}$/i.test(hex)) hex = hex.split('').map((c) => c + c).join('');
    if (!/^[0-9a-f]{6}$/i.test(hex)) return null;
    const channel = (offset) => {
        const value = parseInt(hex.slice(offset, offset + 2), 16) / 255;
        return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    };
    const luminance = 0.2126 * channel(0) + 0.7152 * channel(2) + 0.0722 * channel(4);
    return luminance < 0.4;
}

/**
 * Reads the Office theme's body background, when the host exposes it.
 *
 * @param {object} [office] - The Office global
 * @returns {boolean|null} true for a dark Office theme, null when unknown
 */
export function officeThemeIsDark(office = globalThis.Office) {
    try {
        return isDarkColor(office?.context?.officeTheme?.bodyBackgroundColor);
    } catch {
        return null;
    }
}

/**
 * Picks the data-theme attribute value for a preference. The Office theme
 * outranks the OS preference because the taskpane sits inside Word.
 *
 * @param {string} preference
 * @param {{officeDark?: boolean|null, systemDark?: boolean}} [env]
 * @returns {'light'|'dark'}
 */
export function resolveTheme(preference, { officeDark = null, systemDark = false } = {}) {
    const pref = normalizeThemePreference(preference);
    if (pref !== 'auto') return pref;
    if (officeDark === true || officeDark === false) return officeDark ? 'dark' : 'light';
    return systemDark ? 'dark' : 'light';
}

const DARK_QUERY = '(prefers-color-scheme: dark)';
// matchMedia returns a fresh list per call: watch once per matchMedia source.
let _watchedMatchMedia = null;
let _lastApplied = null;

function systemQuery(matchMedia) {
    if (typeof matchMedia !== 'function') return null;
    try {
        return matchMedia(DARK_QUERY);
    } catch {
        return null;
    }
}

/**
 * Applies a theme preference to the document root. In auto mode a change of
 * the OS color scheme re-applies the last preference.
 *
 * @param {string} preference
 * @param {{root?: HTMLElement, office?: object, matchMedia?: function}} [options]
 * @returns {'light'|'dark'} The attribute value that was applied
 */
export function applyTheme(preference, {
    root = globalThis.document?.documentElement,
    office = globalThis.Office,
    matchMedia = globalThis.matchMedia,
} = {}) {
    const query = systemQuery(matchMedia);
    const theme = resolveTheme(preference, { officeDark: officeThemeIsDark(office), systemDark: !!query?.matches });
    if (root) root.setAttribute('data-theme', theme);
    _lastApplied = { preference, root, office, matchMedia };
    if (query && matchMedia !== _watchedMatchMedia && typeof query.addEventListener === 'function') {
        _watchedMatchMedia = matchMedia;
        query.addEventListener('change', () => {
            if (_lastApplied && normalizeThemePreference(_lastApplied.preference) === 'auto') applyTheme(_lastApplied.preference, _lastApplied);
        });
    }
    return theme;
}
