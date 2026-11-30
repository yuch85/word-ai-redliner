'use strict';

/**
 * Production CSS compaction for the style-loader path.
 *
 * style-loader inlines stylesheets into the JavaScript bundle, so the CSS
 * never reaches an asset minimizer: comments and indentation shipped
 * verbatim and counted against the entrypoint size gate. This loader runs
 * before css-loader and performs only whitespace-safe rewrites:
 *
 *   - removes comments (never inside quoted strings);
 *   - collapses whitespace runs to one space;
 *   - drops whitespace next to `{`, `}`, and `;`.
 *
 * Quoted strings (content: '…', url("…")) are copied byte for byte, and
 * whitespace that separates selector parts (`.a :hover`, `.a .b`) is kept
 * as a single space, so the cascade is unchanged.
 */

function compactCss(source) {
  const input = String(source);
  let out = '';
  let pendingSpace = false;
  let i = 0;

  const emit = (text) => {
    if (pendingSpace) {
      const prev = out[out.length - 1];
      const next = text[0];
      if (out && !'{};'.includes(prev) && !'{};'.includes(next)) out += ' ';
      pendingSpace = false;
    }
    out += text;
  };

  while (i < input.length) {
    const ch = input[i];
    if (ch === '/' && input[i + 1] === '*') {
      const end = input.indexOf('*/', i + 2);
      i = end === -1 ? input.length : end + 2;
      pendingSpace = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < input.length && input[j] !== ch) {
        if (input[j] === '\\') j += 1;
        j += 1;
      }
      emit(input.slice(i, j + 1));
      i = j + 1;
      continue;
    }
    if (/\s/.test(ch)) {
      pendingSpace = true;
      i += 1;
      continue;
    }
    emit(ch);
    i += 1;
  }
  return out.trim();
}

module.exports = function cssCompactLoader(source) {
  return compactCss(source);
};
module.exports.compactCss = compactCss;
