/** @jest-environment jsdom */

/**
 * Production CSS compaction (scripts/css-compact-loader.cjs) must be
 * semantics-preserving: each shipped stylesheet parses to the same rules
 * and declarations before and after compaction.
 */

const fs = require('fs');
const path = require('path');
const { compactCss } = require('../scripts/css-compact-loader.cjs');

function parsedRules(css) {
  const style = document.createElement('style');
  style.textContent = css;
  document.head.appendChild(style);
  // CSSOM keeps selector-list whitespace verbatim; compare it normalized.
  const rules = Array.from(style.sheet.cssRules, (rule) => rule.cssText.replace(/\s+/g, ' '));
  style.remove();
  return rules;
}

describe('compactCss', () => {
  test.each([
    'src/taskpane/taskpane.css',
    'src/taskpane/ui/settings-view.css',
  ])('%s parses to identical rules and shrinks', (file) => {
    const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    const compact = compactCss(source);
    expect(compact.length).toBeLessThan(source.length * 0.85);
    expect(compact).not.toContain('/*');
    const before = parsedRules(source);
    expect(before.length).toBeGreaterThan(20);
    expect(parsedRules(compact)).toEqual(before);
  });

  test('keeps quoted strings and selector-separating spaces intact', () => {
    const css = `/* c */ .a  :hover , .b   .c {\n  content: '  two  spaces /* not a comment */ ';\n  margin : 0  auto ;\n}\n`;
    expect(compactCss(css)).toBe(".a :hover , .b .c{content: '  two  spaces /* not a comment */ ';margin : 0 auto;}");
  });

  test('handles escaped quotes and an unterminated comment', () => {
    expect(compactCss('.q { content: "a\\"b" ; } /* trailing')).toBe('.q{content: "a\\"b";}');
  });
});
