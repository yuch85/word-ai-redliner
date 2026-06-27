/**
 * Unit tests for src/lib/document-comparison.js pure helpers.
 */
const {
  buildComparisonRuns,
  extractTextFromDocumentXml,
} = require('../src/lib/document-comparison.js');

describe('extractTextFromDocumentXml', () => {
  test('preserves paragraph breaks and decodes XML entities', () => {
    const xml = `
      <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:body>
          <w:p><w:r><w:t>Alpha &amp; Beta</w:t></w:r></w:p>
          <w:p><w:r><w:t>Less &lt; More</w:t></w:r></w:p>
        </w:body>
      </w:document>`;

    expect(extractTextFromDocumentXml(xml)).toBe('Alpha & Beta\nLess < More');
  });

  test('keeps tab and line break tokens in order', () => {
    const xml = `
      <w:p xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:r><w:t>One</w:t></w:r>
        <w:r><w:tab/></w:r>
        <w:r><w:t>Two</w:t></w:r>
        <w:r><w:br/></w:r>
        <w:r><w:t>Three</w:t></w:r>
      </w:p>`;

    expect(extractTextFromDocumentXml(xml)).toBe('One\tTwo\nThree');
  });
});

describe('buildComparisonRuns', () => {
  test('returns deleted and inserted runs for changed text', () => {
    const runs = buildComparisonRuns('The old clause applies.', 'The new clause applies.');

    expect(runs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'deleted', text: expect.stringContaining('old') }),
        expect.objectContaining({ type: 'inserted', text: expect.stringContaining('new') }),
      ])
    );
  });
});
