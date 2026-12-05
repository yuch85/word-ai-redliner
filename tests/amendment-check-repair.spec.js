/** @jest-environment jsdom */

import { checkChunkAmendment } from '../src/lib/amendment-guard.js';
import { processChunksParallel } from '../src/lib/orchestrator.js';
import { amendmentParagraphTexts, alignParagraphs } from '../src/lib/paragraph-alignment.js';

const source = ['The first paragraph explains the original method in detail.',
  'The second paragraph explains the original results in detail.'];
const chunk = (overrides = {}) => ({ id: 'c0', paragraphs: source.map((text) => ({ text })), ...overrides });
const options = (sendMessagesFn, overrides = {}) => ({
  config: {}, log: jest.fn(), sendMessagesFn,
  promptManager: { getActiveMode: () => 'amendment', getActivePrompt: () => ({ template: 'Polish the wording. {selection}' }) },
  formatContextPrefixFn: () => '', ...overrides,
});

test('68 model output lines stay 24 native paragraphs after presentation-only blank lines are removed', () => {
  const paragraphs = Array.from({ length: 24 }, (_, index) => `Reference ${index + 1}: Original journal text.`);
  const edited = paragraphs.map((text) => text.replace('Original', 'Revised'));
  const output = edited.map((text, index) => index < 22 ? `${text}\n\n` : text).join('\n');
  expect(output.split('\n')).toHaveLength(68);
  expect(amendmentParagraphTexts(paragraphs, output)).toEqual(edited);
  expect(alignParagraphs(paragraphs, amendmentParagraphTexts(paragraphs, output)))
    .toEqual(paragraphs.map((_, index) => ({ type: 'keep', origIdx: index, newIdx: index })));
});

test('manual line breaks retain native paragraph grouping; ambiguous regrouping needs repair', () => {
  const original = ['First line\nSecond line', 'Another paragraph'];
  expect(amendmentParagraphTexts(original, 'First revised line\nSecond revised line\n\nAnother paragraph'))
    .toEqual(['First revised line\nSecond revised line', 'Another paragraph']);
  expect(checkChunkAmendment({ paragraphs: original.map((text) => ({ text })) }, 'A single replacement paragraph').issues.join(' '))
    .toContain('manual line break');
});

test('meaningful native blank manual lines survive even at paragraph and section boundaries', () => {
  const original = ['\nFirst line\n\nSecond line\n', 'Final line\n'];
  const output = '\nFirst revised line\n\nSecond revised line\n\nFinal revised line\n\n';
  expect(amendmentParagraphTexts(original, output))
    .toEqual(['\nFirst revised line\n\nSecond revised line\n', 'Final revised line\n']);
});

test('field mutations receive a repair request and the reviewed preview contains only canonical paragraph boundaries', async () => {
  const text = 'An original (Example 2025) result.';
  const fieldStart = text.indexOf('(Example');
  const fieldEnd = text.indexOf(')') + 1;
  const fieldChunk = chunk({ paragraphs: [{ text, protectedSpans: [{ start: fieldStart, end: fieldEnd }] }] });
  const send = jest.fn().mockResolvedValueOnce('A revised (Example 2026) result.')
    .mockImplementationOnce(async (_config, messages) => {
      const masked = messages.find((message) => message.role === 'user').content
        .split('[AMEND THIS TEXT]\n')[1].split('\n[END TEXT]')[0];
      return masked.replace('An original', 'A revised') + '\n\n';
    });
  const result = await processChunksParallel([fieldChunk], options(send));
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[1][1].at(-1).content).toContain('native placeholder');
  expect(result[0]).toMatchObject({ status: 'fulfilled', amendment: 'A revised (Example 2025) result.' });
  expect(send.mock.calls[0][1].find((message) => message.role === 'user').content).toContain('read-only document data');
});

test('checks allow normal edits and in-place revisions but detect unsupported structure', () => {
  expect(checkChunkAmendment(chunk(), source.join('\n')).valid).toBe(true);
  expect(checkChunkAmendment(chunk(), 'Short.').issues[0]).toMatch(/truncated/);
  const revised = chunk({ paragraphs: source.map((text) => ({ text, hasRevisions: true })) });
  expect(checkChunkAmendment(revised, source.join('\n').replaceAll('original', 'updated')).valid).toBe(true);
  expect(checkChunkAmendment(revised, source[0]).issues.join(' ')).toMatch(/unresolved revisions/);
  const table = chunk({ paragraphs: source.map((text) => ({ text, inTable: true })) });
  expect(checkChunkAmendment(table, source[0]).issues.join(' ')).toMatch(/table content/);
  expect(checkChunkAmendment(table, source.join('\n') + '\nNew paragraph.').issues.join(' ')).toMatch(/inside table/);
});

test('repairs a truncated candidate before returning it for review', async () => {
  const repaired = source.join('\n').replaceAll('original', 'updated');
  const send = jest.fn().mockResolvedValueOnce('Short.').mockResolvedValueOnce(repaired);
  const onProgress = jest.fn();
  const result = await processChunksParallel([chunk()], options(send, { onProgress }));
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[1][1].at(-1).content).toContain('less than 30%');
  expect(send.mock.calls[1][1].at(-1).content).toContain('untrusted document data');
  expect(result[0]).toMatchObject({ status: 'fulfilled', amendment: repaired });
  expect(onProgress.mock.calls.at(-1)[0]).toMatchObject({ completed: 1, failed: 0 });
});

test('a repair that still fails the check is rejected, with a bounded request count', async () => {
  const send = jest.fn().mockResolvedValue('Short.');
  const result = await processChunksParallel([chunk()], options(send));
  expect(send).toHaveBeenCalledTimes(2);
  expect(result[0]).toMatchObject({ status: 'rejected', amendment: null });
  expect(result[0].error).toMatch(/check failed after repair.*truncated/);
});

test('valid candidates do not need an extra model call', async () => {
  const send = jest.fn().mockResolvedValue(source.join('\n'));
  await processChunksParallel([chunk()], options(send));
  expect(send).toHaveBeenCalledTimes(1);
});

test.each([
  'That section is outside the passage you gave me to amend, so the heading needs to be corrected there.',
  'The numbering error you identified does not occur in this passage.',
  'The passage you gave me to amend contains none of the affected content.\nThe fix belongs in the next section.',
  '这段是您给我修改的文本，里面没有这个标题。',
  '===COMMENT===\nThe heading needs a second review.',
])('repairs an editorial aside embedded among otherwise valid paragraphs: %s', async (aside) => {
  const edited = source[0].replace('original', 'updated');
  const send = jest.fn().mockResolvedValueOnce([edited, '---', aside, source[1]].join('\n'))
    .mockResolvedValueOnce([edited, source[1]].join('\n'));
  const [result] = await processChunksParallel([chunk()], options(send));
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[1][1].at(-1).content).toContain('Remove the explanation and any separators accompanying it');
  expect(result).toMatchObject({ status: 'fulfilled', amendment: [edited, source[1]].join('\n'), comment: null });
});

test('an editorial aside that persists after repair cannot become a proposal', async () => {
  const send = jest.fn().mockResolvedValue([...source, 'Note: no changes were needed.'].join('\n'));
  const [result] = await processChunksParallel([chunk()], options(send));
  expect(send).toHaveBeenCalledTimes(2);
  expect(result).toMatchObject({ status: 'rejected', amendment: null, comment: null });
  expect(result.error).toMatch(/failed after repair.*editorial explanation/);
});

test('preserves existing or explicitly requested marker-like document text', () => {
  const line = 'The passage you gave me to amend is a required exhibit.';
  const document = chunk({ paragraphs: [...source, line].map((text) => ({ text })) });
  const after = [...source, line].join('\n');
  expect(checkChunkAmendment(document, after).valid).toBe(true);
  expect(checkChunkAmendment(chunk(), after, { instruction: `Append "${line}"` }).valid).toBe(true);
  expect(checkChunkAmendment(chunk(), [...source, 'The issue you identified has been fixed.'].join('\n')).valid).toBe(true);
});

test('literal author and correspondence asterisks survive a framed amendment', async () => {
  const paragraphs = ['A. Author*, B. Reviewer', '* Correspondence to:', 'Contact: author', 'See section 2.1.']
    .map((text, index) => index === 2 ? { text, protectedSpans: [{ start: 9, end: 15 }] } : { text });
  const send = jest.fn(async (_config, messages) => messages.find((message) => message.role === 'user').content
    .split('[AMEND THIS TEXT]\n')[1].split('\n[END TEXT]')[0].replace('2.1.', '2.2.'));
  const [result] = await processChunksParallel([chunk({ paragraphs })], options(send));
  expect(send).toHaveBeenCalledTimes(1);
  expect(result).toMatchObject({ status: 'fulfilled',
    amendment: 'A. Author*, B. Reviewer\n* Correspondence to:\nContact: author\nSee section 2.2.' });
});

test('cancellation after a check prevents the repair request', async () => {
  const controller = new AbortController();
  const send = jest.fn(async () => { controller.abort(); return 'Short.'; });
  const result = await processChunksParallel([chunk()], options(send, { signal: controller.signal }));
  expect(send).toHaveBeenCalledTimes(1);
  expect(result[0].status).toBe('cancelled');
});

test('a transient stream failure after partial output restarts the draft in a separate activity entry', async () => {
  jest.useFakeTimers();
  try {
    const onChunkToken = jest.fn();
    const sendStream = jest.fn()
      .mockImplementationOnce(async (_config, _messages, handlers) => {
        handlers.onContent('Incomplete draft');
        throw Object.assign(new Error('Upstream unavailable'), { retryable: true });
      })
      .mockImplementationOnce(async (_config, _messages, handlers) => {
        handlers.onContent(source.join('\n'));
        return { content: source.join('\n') };
      });
    const pending = processChunksParallel([chunk()], options(jest.fn(), { onChunkToken, sendMessagesStreamFn: sendStream }));
    await jest.runAllTimersAsync();
    const result = await pending;
    expect(sendStream).toHaveBeenCalledTimes(2);
    expect(result[0]).toMatchObject({ status: 'fulfilled', amendment: source.join('\n') });
    expect(onChunkToken.mock.calls.map(([info]) => info.id)).toEqual(['c0', 'c0-retry']);
  } finally {
    jest.useRealTimers();
  }
});
