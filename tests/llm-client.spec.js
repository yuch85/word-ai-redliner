/**
 * Unit tests for src/lib/llm-client.js
 * Tests stripThinkTags, sendPrompt, sendMessages, and testConnection exports.
 */
const { stripThinkTags, stripChunkDelimiters, sendPrompt, sendMessages, testConnection } = require('../src/lib/llm-client.js');
const helloMessages = [
  { role: 'system', content: expect.stringContaining('Claric runtime context at request start') },
  { role: 'user', content: 'Hello' },
];

// ============================================================================
// stripThinkTags
// ============================================================================

describe('stripThinkTags', () => {
  test('returns empty string unchanged', () => {
    expect(stripThinkTags('')).toBe('');
  });

  test('returns null unchanged', () => {
    expect(stripThinkTags(null)).toBe(null);
  });

  test('returns undefined unchanged', () => {
    expect(stripThinkTags(undefined)).toBe(undefined);
  });

  test('removes single-line <think>content</think> blocks', () => {
    const input = 'Hello <think>reasoning here</think> World';
    expect(stripThinkTags(input)).toBe('Hello  World');
  });

  test('removes multi-line <think>\\ncontent\\n</think> blocks', () => {
    const input = 'Hello\n<think>\nsome reasoning\nacross lines\n</think>\nWorld';
    expect(stripThinkTags(input)).toBe('Hello\n\nWorld');
  });

  test('removes orphaned </think> tags (closing without opening)', () => {
    const input = 'Some text </think> more text';
    expect(stripThinkTags(input)).toBe('Some text  more text');
  });

  test('removes orphaned <think> tags (opening without closing)', () => {
    const input = 'Some text <think> more text';
    expect(stripThinkTags(input)).toBe('Some text  more text');
  });

  test('handles empty <think></think> tags', () => {
    const input = 'Before <think></think> After';
    expect(stripThinkTags(input)).toBe('Before  After');
  });

  test('trims leading/trailing whitespace and collapses 3+ newlines to 2', () => {
    const input = '  Hello\n\n\n\nWorld  ';
    expect(stripThinkTags(input)).toBe('Hello\n\nWorld');
  });

  test('calls log callback with "Cleaned reasoning artifacts from response" when tags found', () => {
    const log = jest.fn();
    stripThinkTags('Hello <think>test</think> World', log);
    expect(log).toHaveBeenCalledWith('Cleaned reasoning artifacts from response', 'info');
  });

  test('does NOT call log when no tags present', () => {
    const log = jest.fn();
    stripThinkTags('Hello World', log);
    expect(log).not.toHaveBeenCalled();
  });

  test('is case-insensitive (handles <Think>, <THINK>)', () => {
    const input1 = 'Hello <Think>reasoning</Think> World';
    expect(stripThinkTags(input1)).toBe('Hello  World');

    const input2 = 'Hello <THINK>reasoning</THINK> World';
    expect(stripThinkTags(input2)).toBe('Hello  World');
  });

  test('handles multiple think blocks', () => {
    const input = '<think>first</think>Hello<think>second</think> World';
    expect(stripThinkTags(input)).toBe('Hello World');
  });

  test('handles text with no think tags (passes through)', () => {
    const input = 'Just regular text here.';
    expect(stripThinkTags(input)).toBe('Just regular text here.');
  });
});

// ============================================================================
// stripChunkDelimiters
// ============================================================================

describe('stripChunkDelimiters', () => {
  test('returns empty string unchanged', () => {
    expect(stripChunkDelimiters('')).toBe('');
  });

  test('returns null unchanged', () => {
    expect(stripChunkDelimiters(null)).toBe(null);
  });

  test('returns undefined unchanged', () => {
    expect(stripChunkDelimiters(undefined)).toBe(undefined);
  });

  test('removes [END TEXT] marker on its own line', () => {
    const input = 'Some amended text here.\n[END TEXT]';
    expect(stripChunkDelimiters(input)).toBe('Some amended text here.');
  });

  test('removes [AMEND THIS TEXT] marker on its own line', () => {
    const input = '[AMEND THIS TEXT]\nSome amended text here.';
    expect(stripChunkDelimiters(input)).toBe('Some amended text here.');
  });

  test('removes [CONTEXT - DO NOT AMEND] marker on its own line', () => {
    const input = '[CONTEXT - DO NOT AMEND]\nOverlap text\n[END CONTEXT]\n\nAmended text';
    expect(stripChunkDelimiters(input)).toBe('Overlap text\n\nAmended text');
  });

  test('removes [END CONTEXT] marker on its own line', () => {
    const input = 'Previous text\n[END CONTEXT]\nAmended text';
    expect(stripChunkDelimiters(input)).toBe('Previous text\n\nAmended text');
  });

  test('removes all four markers in a complete prompt echo', () => {
    const input = '[CONTEXT - DO NOT AMEND]\nOverlap paragraph\n[END CONTEXT]\n\n[AMEND THIS TEXT]\nActual amended text here.\n[END TEXT]';
    expect(stripChunkDelimiters(input)).toBe('Overlap paragraph\n\nActual amended text here.');
  });

  test('handles markers with leading/trailing whitespace on the line', () => {
    const input = 'Amended text\n  [END TEXT]  ';
    expect(stripChunkDelimiters(input)).toBe('Amended text');
  });

  test('is case-insensitive', () => {
    const input = 'Amended text\n[end text]';
    expect(stripChunkDelimiters(input)).toBe('Amended text');
  });

  test('does not match partial markers embedded in text', () => {
    const input = 'The [END TEXT] marker should only match on its own line, not here.';
    expect(stripChunkDelimiters(input)).toBe('The [END TEXT] marker should only match on its own line, not here.');
  });

  test('passes through text with no markers unchanged', () => {
    const input = 'Regular amended text\nwith multiple paragraphs\nand no markers.';
    expect(stripChunkDelimiters(input)).toBe('Regular amended text\nwith multiple paragraphs\nand no markers.');
  });

  test('collapses triple+ newlines to double after removal', () => {
    const input = 'Before\n\n[END CONTEXT]\n\nAfter';
    const result = stripChunkDelimiters(input);
    expect(result).not.toContain('\n\n\n');
  });

  test('calls log callback when markers are found', () => {
    const log = jest.fn();
    stripChunkDelimiters('text\n[END TEXT]', log);
    expect(log).toHaveBeenCalledWith('Stripped chunk delimiter markers from response', 'info');
  });

  test('does NOT call log when no markers present', () => {
    const log = jest.fn();
    stripChunkDelimiters('Regular text', log);
    expect(log).not.toHaveBeenCalled();
  });
});

// ============================================================================
// sendPrompt
// ============================================================================

describe('sendPrompt', () => {
  let realAbortController;
  beforeEach(() => {
    global.fetch = jest.fn();
    realAbortController = global.AbortController;
    global.AbortController = jest.fn().mockImplementation(() => ({
      signal: 'mock-signal',
      abort: jest.fn()
    }));
    jest.useFakeTimers();
  });

  afterEach(() => {
    global.fetch = undefined;
    // Restore (do not delete): the real AbortController is an own global
    // property, and later describes (testConnection) need it.
    global.AbortController = realAbortController;
    jest.useRealTimers();
  });

  test('constructs correct request body { model, messages, stream: false }', async () => {
    global.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: 'response text' } }]
      })
    });

    await sendPrompt({ url: '/vllm', apiKey: '', model: 'test-model' }, 'Hello');

    const fetchCall = global.fetch.mock.calls[0];
    const body = JSON.parse(fetchCall[1].body);
    expect(body).toEqual({
      model: 'test-model',
      messages: helloMessages,
      stream: false,
      temperature: 1,
    });
  });

  test('sends configured temperature and reasoning effort', async () => {
    global.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({ choices: [{ message: { content: 'response text' } }] }),
    });

    await sendPrompt({
      url: '/vllm', apiKey: '', model: 'test-model', thinkingLevel: 'medium', temperature: 0.4,
    }, 'Hello');

    const body = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(body.temperature).toBe(0.4);
    expect(body.reasoning_effort).toBe('medium');
  });

  test('omits reasoning effort for the default thinking level', async () => {
    global.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({ choices: [{ message: { content: 'response text' } }] }),
    });

    await sendPrompt({ url: '/vllm', apiKey: '', model: 'test-model', thinkingLevel: 'default', temperature: 1 }, 'Hello');

    const body = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(body.temperature).toBe(1);
    expect(body).not.toHaveProperty('reasoning_effort');
  });

  test('appends /v1/chat/completions to config.url (stripping trailing slashes)', async () => {
    global.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: 'response' } }]
      })
    });

    await sendPrompt({ url: '/vllm/', apiKey: '', model: 'test' }, 'Hello');

    const fetchCall = global.fetch.mock.calls[0];
    expect(fetchCall[0]).toBe('/vllm/v1/chat/completions');
  });

  test('uses config.apiPath as the API prefix when provided (GLM)', async () => {
    global.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: 'response' } }]
      })
    });

    await sendPrompt({ url: '/glm', apiPath: '/api/paas/v4', apiKey: 'k', model: 'glm-4.5' }, 'Hello');

    const fetchCall = global.fetch.mock.calls[0];
    expect(fetchCall[0]).toBe('/glm/api/paas/v4/chat/completions');
  });

  test('does not double-append the default /v1 prefix when the URL already ends with it', async () => {
    // Regression: users entering the conventional full endpoint
    // (https://host/v1) got https://host/v1/v1/chat/completions → 404 with
    // no hint that the URL, not the endpoint, was wrong.
    global.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({ choices: [{ message: { content: 'response' } }] })
    });

    await sendPrompt({ url: 'https://llm.example.com/v1', apiKey: '', model: 'test' }, 'Hello');
    expect(global.fetch.mock.calls[0][0]).toBe('https://llm.example.com/v1/chat/completions');
  });

  test('does not double-append a custom apiPath prefix either (GLM full URL)', async () => {
    global.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({ choices: [{ message: { content: 'response' } }] })
    });

    await sendPrompt({ url: 'https://open.bigmodel.cn/api/paas/v4', apiPath: '/api/paas/v4', apiKey: 'k', model: 'glm-4.5' }, 'Hello');
    expect(global.fetch.mock.calls[0][0]).toBe('https://open.bigmodel.cn/api/paas/v4/chat/completions');
  });

  test('includes Authorization Bearer header when config.apiKey is non-empty', async () => {
    global.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: 'response' } }]
      })
    });

    await sendPrompt({ url: '/vllm', apiKey: 'my-secret-key', model: 'test' }, 'Hello');

    const fetchCall = global.fetch.mock.calls[0];
    expect(fetchCall[1].headers['Authorization']).toBe('Bearer my-secret-key');
  });

  test('omits Authorization header when config.apiKey is empty/falsy', async () => {
    global.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: 'response' } }]
      })
    });

    await sendPrompt({ url: '/vllm', apiKey: '', model: 'test' }, 'Hello');

    const fetchCall = global.fetch.mock.calls[0];
    expect(fetchCall[1].headers['Authorization']).toBeUndefined();
  });

  test('extracts data.choices[0].message.content from response', async () => {
    global.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: 'extracted content' } }]
      })
    });

    const result = await sendPrompt({ url: '/vllm', apiKey: '', model: 'test' }, 'Hello');
    expect(result).toBe('extracted content');
  });

  test('applies stripThinkTags to the extracted content', async () => {
    global.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: '<think>reasoning</think>Clean text' } }]
      })
    });

    const result = await sendPrompt({ url: '/vllm', apiKey: '', model: 'test' }, 'Hello');
    expect(result).toBe('Clean text');
  });

  test('throws on non-ok HTTP response with status code in error message', async () => {
    global.fetch.mockResolvedValue({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error'
    });

    await expect(
      sendPrompt({ url: '/vllm', apiKey: '', model: 'test', maxRetries: 0 }, 'Hello')
    ).rejects.toThrow('HTTP 500');
  });

  test('HTTP error message includes the backend error body', async () => {
    global.fetch.mockResolvedValue({
      ok: false,
      status: 429,
      statusText: '',
      text: async () => '{"error":{"message":"rate limited, retry after 30s"}}'
    });

    await expect(
      sendPrompt({ url: '/vllm', apiKey: '', model: 'test', maxRetries: 0 }, 'Hello')
    ).rejects.toThrow('HTTP 429: rate limited, retry after 30s');
  });

  test.each([
    ['gateway envelope', '{"error":{"message":"The requested model is not available.","type":"overloaded_error","param":"","code":null}}',
      'HTTP 503: The requested model is not available. [overloaded_error]'],
    ['Anthropic envelope', '{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}', 'HTTP 503: Overloaded [overloaded_error]'],
    ['string error', '{"error":"no channel"}', 'HTTP 503: no channel'],
    ['top-level message', '{"message":"no channel"}', 'HTTP 503: no channel'],
    ['JSON without a message', '{"error":{"code":7}}', 'HTTP 503: {"error":{"code":7}}'],
    ['plain text', 'bad gateway', 'HTTP 503: bad gateway'],
  ])('reports the provider message from a %s', async (_name, body, expected) => {
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 503, statusText: '', text: async () => body });
    await expect(sendPrompt({ url: '/vllm', apiKey: '', model: 'test', maxRetries: 0 }, 'Hello')).rejects.toThrow(new Error(expected));
  });

  test('keeps a long provider message bounded after removing its envelope', async () => {
    const message = 'x'.repeat(500);
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 503, statusText: '', text: async () => JSON.stringify({ error: { message } }) });
    await expect(sendPrompt({ url: '/vllm', apiKey: '', model: 'test', maxRetries: 0 }, 'Hello'))
      .rejects.toThrow(new Error(`HTTP 503: ${'x'.repeat(300)}`));
  });

  test('HTTP error without a readable body still reports the status line', async () => {
    global.fetch.mockResolvedValue({
      ok: false,
      status: 502,
      statusText: 'Bad Gateway'
    });

    await expect(
      sendPrompt({ url: '/vllm', apiKey: '', model: 'test', maxRetries: 0 }, 'Hello')
    ).rejects.toThrow('HTTP 502 Bad Gateway');
  });

  test('uses AbortController with 120-second timeout', async () => {
    global.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: 'response' } }]
      })
    });

    await sendPrompt({ url: '/vllm', apiKey: '', model: 'test' }, 'Hello');

    // Verify AbortController was instantiated
    expect(global.AbortController).toHaveBeenCalled();

    // Verify fetch was called with the abort signal
    const fetchCall = global.fetch.mock.calls[0];
    expect(fetchCall[1].signal).toBe('mock-signal');
  });

  test('returns empty string when choices array is empty or missing', async () => {
    global.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({ choices: [] })
    });

    const result = await sendPrompt({ url: '/vllm', apiKey: '', model: 'test' }, 'Hello');
    expect(result).toBe('');
  });
});

// ============================================================================
// testConnection
// ============================================================================

describe('testConnection', () => {
  beforeEach(() => {
    global.fetch = jest.fn();
  });

  afterEach(() => {
    delete global.fetch;
  });

  test('calls GET on config.url + /v1/models', async () => {
    global.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [{ id: 'model-1' }, { id: 'model-2' }]
      })
    });

    await testConnection({ url: '/ollama', apiKey: '' });

    const fetchCall = global.fetch.mock.calls[0];
    expect(fetchCall[0]).toBe('/ollama/v1/models');
    expect(fetchCall[1].method).toBe('GET');
  });

  test('models endpoint also avoids double-appending the /v1 prefix', async () => {
    global.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({ data: [{ id: 'm' }] })
    });

    await testConnection({ url: 'https://llm.example.com/v1', apiKey: '' });
    expect(global.fetch.mock.calls[0][0]).toBe('https://llm.example.com/v1/models');
  });

  test('honors config.apiPath for the models endpoint (GLM)', async () => {
    global.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({ data: [{ id: 'glm-4.5' }] })
    });

    await testConnection({ url: '/glm', apiPath: '/api/paas/v4', apiKey: 'k' });

    const fetchCall = global.fetch.mock.calls[0];
    expect(fetchCall[0]).toBe('/glm/api/paas/v4/models');
    expect(fetchCall[1].headers.Authorization).toBe('Bearer k');
  });

  test('includes Authorization header when apiKey provided', async () => {
    global.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [{ id: 'model-1' }]
      })
    });

    await testConnection({ url: '/vllm', apiKey: 'secret' });

    const fetchCall = global.fetch.mock.calls[0];
    expect(fetchCall[1].headers['Authorization']).toBe('Bearer secret');
  });

  test('returns { connected: true, models: [{id}] } from data.data array', async () => {
    global.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [
          { id: 'gpt-oss:20b', object: 'model', created: 123 },
          { id: 'llama2', object: 'model', created: 456 }
        ]
      })
    });

    const result = await testConnection({ url: '/ollama', apiKey: '' });
    expect(result).toEqual({
      connected: true,
      models: [{ id: 'gpt-oss:20b' }, { id: 'llama2' }]
    });
  });

  test('throws on non-ok HTTP response', async () => {
    global.fetch.mockResolvedValue({
      ok: false,
      status: 401,
      statusText: 'Unauthorized'
    });

    await expect(
      testConnection({ url: '/vllm', apiKey: '' })
    ).rejects.toThrow('HTTP 401');
  });

  test('HTTP error message includes the backend error body', async () => {
    global.fetch.mockResolvedValue({
      ok: false,
      status: 429,
      statusText: '',
      text: async () => '{"error":{"message":"rate limited, retry after 30s"}}'
    });

    await expect(
      testConnection({ url: '/vllm', apiKey: '' })
    ).rejects.toThrow('HTTP 429: rate limited, retry after 30s');
  });

  test('times out when the backend never answers', async () => {
    jest.useFakeTimers();
    global.fetch = jest.fn((_url, opts) => new Promise((_resolve, reject) => {
      opts.signal.addEventListener('abort', () => {
        const err = new Error('The operation was aborted.');
        err.name = 'AbortError';
        reject(err);
      });
    }));

    // Reject path via fake timers: advance past the 30s probe bound.
    const settled = testConnection({ url: '/ollama', apiKey: '' }).then(
      () => { throw new Error('expected testConnection to reject'); },
      (err) => err
    );
    jest.advanceTimersByTime(30001);
    const err = await settled;

    expect(err.name).toBe('TimeoutError');
    expect(err.message).toMatch(/timed out after 30s/);
    // The probe is bound: fetch receives an abort signal.
    expect(global.fetch.mock.calls[0][1].signal).toBeDefined();

    jest.useRealTimers();
  });

  test('handles empty data array', async () => {
    global.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({ data: [] })
    });

    const result = await testConnection({ url: '/ollama', apiKey: '' });
    expect(result).toEqual({ connected: true, models: [] });
  });

  test('handles missing data field gracefully', async () => {
    global.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({})
    });

    const result = await testConnection({ url: '/ollama', apiKey: '' });
    expect(result).toEqual({ connected: true, models: [] });
  });
});

// ============================================================================
// sendMessages
// ============================================================================

describe('sendMessages', () => {
  let mockAbortFn;
  let mockSignal;
  let realAbortController;

  beforeEach(() => {
    global.fetch = jest.fn();
    realAbortController = global.AbortController;
    mockAbortFn = jest.fn();
    mockSignal = { aborted: false, addEventListener: jest.fn(), removeEventListener: jest.fn() };
    global.AbortController = jest.fn().mockImplementation(() => ({
      signal: mockSignal,
      abort: mockAbortFn
    }));
    jest.useFakeTimers();
  });

  afterEach(() => {
    global.fetch = undefined;
    global.AbortController = realAbortController;
    jest.useRealTimers();
  });

  test('sends messages array in request body (not flattened to single string)', async () => {
    global.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: 'response text' } }]
      })
    });

    const messages = [
      { role: 'system', content: 'You are a legal document reviewer.' },
      { role: 'user', content: 'Review this clause: ...' }
    ];

    await sendMessages({ url: '/vllm', apiKey: '', model: 'test-model' }, messages);

    const fetchCall = global.fetch.mock.calls[0];
    const body = JSON.parse(fetchCall[1].body);
    expect(body.messages).toEqual([
      { role: 'system', content: expect.stringContaining(`${messages[0].content}\n\nClaric runtime context`) },
      messages[1],
    ]);
    expect(body.model).toBe('test-model');
    expect(body.stream).toBe(false);
    expect(body.temperature).toBe(1);
    expect(body).not.toHaveProperty('reasoning_effort');
  });

  test('sends configured temperature and reasoning effort', async () => {
    global.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({ choices: [{ message: { content: 'response text' } }] }),
    });

    await sendMessages({
      url: '/vllm', apiKey: '', model: 'test-model', thinkingLevel: 'low', temperature: 1.4,
    }, [{ role: 'user', content: 'Hello' }]);

    const body = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(body.temperature).toBe(1.4);
    expect(body.reasoning_effort).toBe('low');
  });

  test('preserves system and user roles in the messages array', async () => {
    global.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: 'ok' } }]
      })
    });

    const messages = [
      { role: 'system', content: 'System instructions here.' },
      { role: 'user', content: 'User content here.' }
    ];

    await sendMessages({ url: '/vllm', apiKey: '', model: 'test' }, messages);

    const fetchCall = global.fetch.mock.calls[0];
    const body = JSON.parse(fetchCall[1].body);
    expect(body.messages[0].role).toBe('system');
    expect(body.messages[0].content).toContain('System instructions here.\n\nClaric runtime context');
    expect(messages[0].content).toBe('System instructions here.');
    expect(body.messages[1].role).toBe('user');
    expect(body.messages[1].content).toBe('User content here.');
  });

  test('takes a fresh, offset-aware clock snapshot without modifying structured messages', async () => {
    global.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({ choices: [{ message: { content: 'ok' } }] }),
    });
    const instruction = Object.freeze({ type: 'text', text: 'Keep the original wording.' });
    const messages = [
      Object.freeze({ role: 'system', content: Object.freeze([instruction]) }),
      { role: 'user', content: 'What is the date today?' },
    ];
    const config = { url: '/vllm', apiKey: '', model: 'test' };
    const { timeZone, locale } = new Intl.DateTimeFormat().resolvedOptions();

    for (const time of ['2026-12-03T15:59:59Z', '2026-12-03T16:00:00Z']) {
      const now = new Date(time);
      jest.setSystemTime(now);
      await sendMessages(config, messages);

      const body = JSON.parse(global.fetch.mock.calls.at(-1)[1].body);
      const weekday = new Intl.DateTimeFormat('en-US', { weekday: 'long' }).format(now);
      const [original, runtime] = body.messages[0].content;
      expect(original).toEqual(instruction);
      expect(runtime.type).toBe('text');
      expect(body.messages[0].content).toHaveLength(2);
      expect(body.messages.slice(1)).toEqual(messages.slice(1));
      const dateTime = runtime.text.match(/Current local date and time: (\S+) /)[1];
      expect(dateTime).toMatch(/T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);
      expect(Date.parse(dateTime)).toBe(now.getTime());
      expect(dateTime.slice(11, 19)).toBe(now.toTimeString().slice(0, 8));
      expect(runtime.text).toContain(`${dateTime} (${weekday})`);
      expect(runtime.text).toContain(`Time zone: ${timeZone}`);
      expect(runtime.text).toContain(`Regional formatting locale: ${locale}`);
    }
  });

  test('strips think tags from response (reuses stripThinkTags)', async () => {
    global.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: '<think>reasoning</think>Clean output' } }]
      })
    });

    const messages = [{ role: 'user', content: 'Hello' }];
    const result = await sendMessages({ url: '/vllm', apiKey: '', model: 'test' }, messages);
    expect(result).toBe('Clean output');
  });

  test('respects abort signal (throws on aborted signal)', async () => {
    // Simulate fetch rejecting due to abort
    global.fetch.mockRejectedValue(new DOMException('The operation was aborted.', 'AbortError'));

    const externalSignal = {
      aborted: true,
      addEventListener: jest.fn(),
      removeEventListener: jest.fn()
    };

    const messages = [{ role: 'user', content: 'Hello' }];
    await expect(
      sendMessages({ url: '/vllm', apiKey: '', model: 'test' }, messages, null, externalSignal)
    ).rejects.toThrow();
  });

  test('uses configurable timeout (default 30000ms), not hardcoded 120000ms', async () => {
    global.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: 'response' } }]
      })
    });

    const messages = [{ role: 'user', content: 'Hello' }];

    // Test with default timeout
    await sendMessages({ url: '/vllm', apiKey: '', model: 'test' }, messages);

    // Verify fetch was called with the internal signal
    const fetchCall = global.fetch.mock.calls[0];
    expect(fetchCall[1].signal).toBeDefined();
  });

  test('returns cleaned response text on success', async () => {
    global.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: '  The amended text is here.  ' } }]
      })
    });

    const messages = [{ role: 'user', content: 'Amend this' }];
    const result = await sendMessages({ url: '/vllm', apiKey: '', model: 'test' }, messages);
    expect(result).toBe('The amended text is here.');
  });

  test('throws on non-ok HTTP response', async () => {
    global.fetch.mockResolvedValue({
      ok: false,
      status: 503,
      statusText: 'Service Unavailable'
    });

    const messages = [{ role: 'user', content: 'Hello' }];
    await expect(
      sendMessages({ url: '/vllm', apiKey: '', model: 'test', maxRetries: 0 }, messages)
    ).rejects.toThrow('HTTP 503');
  });

  test('includes Authorization header when apiKey provided', async () => {
    global.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: 'ok' } }]
      })
    });

    const messages = [{ role: 'user', content: 'Hello' }];
    await sendMessages({ url: '/vllm', apiKey: 'secret-key', model: 'test' }, messages);

    const fetchCall = global.fetch.mock.calls[0];
    expect(fetchCall[1].headers['Authorization']).toBe('Bearer secret-key');
  });

  test('appends /v1/chat/completions to config.url', async () => {
    global.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: 'ok' } }]
      })
    });

    const messages = [{ role: 'user', content: 'Hello' }];
    await sendMessages({ url: '/vllm/', apiKey: '', model: 'test' }, messages);

    const fetchCall = global.fetch.mock.calls[0];
    expect(fetchCall[0]).toBe('/vllm/v1/chat/completions');
  });
});

// ============================================================================
// sendPrompt backward compatibility
// ============================================================================

describe('sendPrompt backward compatibility', () => {
  beforeEach(() => {
    global.fetch = jest.fn();
    global.AbortController = jest.fn().mockImplementation(() => ({
      signal: 'mock-signal',
      abort: jest.fn()
    }));
    jest.useFakeTimers();
  });

  afterEach(() => {
    delete global.fetch;
    jest.useRealTimers();
  });

  test('existing sendPrompt still works unchanged', async () => {
    global.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: 'response from sendPrompt' } }]
      })
    });

    const result = await sendPrompt({ url: '/vllm', apiKey: '', model: 'test' }, 'Hello');
    expect(result).toBe('response from sendPrompt');

    const fetchCall = global.fetch.mock.calls[0];
    const body = JSON.parse(fetchCall[1].body);
    expect(body.messages).toEqual(helloMessages);
  });
});

// ============================================================================
// Model-specific generation parameters (model-capabilities.js integration)
// ============================================================================

describe('model-specific generation parameters', () => {
  let realAbortController;
  beforeEach(() => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ choices: [{ message: { content: 'ok' } }] }),
    });
    realAbortController = global.AbortController;
    global.AbortController = jest.fn().mockImplementation(() => ({
      signal: 'mock-signal',
      abort: jest.fn()
    }));
    jest.useFakeTimers();
  });

  afterEach(() => {
    global.fetch = undefined;
    global.AbortController = realAbortController;
    jest.useRealTimers();
  });

  async function bodyFor(config) {
    await sendPrompt(config, 'Hello');
    return JSON.parse(global.fetch.mock.calls[0][1].body);
  }

  test.each([
    ['default', undefined, 16384],
    ['low', 'low', 16384],
    ['medium', 'medium', 16384],
    ['high', 'high', 32768],
    ['xhigh', 'xhigh', 65536],
    ['max', 'max', 65536],
    ['off', undefined, 16384],
  ])('Zhongkeyu Claude Opus 5.5 sends an output budget at %s effort', async (thinkingLevel, effort, maxTokens) => {
    const body = await bodyFor({
      url: 'https://zhongkeyu.com', apiKey: 'k', provider: 'zhongkeyu',
      model: 'claude-opus-5-5', thinkingLevel, temperature: 1,
    });
    expect(body).toEqual({
      model: 'claude-opus-5-5', messages: helloMessages, stream: false,
      max_tokens: maxTokens, ...(effort ? { reasoning_effort: effort } : {}),
    });
  });

  test('Zhongkeyu DeepSeek V4 Pro uses its existing request at default effort', async () => {
    const body = await bodyFor({
      url: 'https://zhongkeyu.com', apiKey: 'k', provider: 'zhongkeyu',
      model: 'deepseek-v4-pro', thinkingLevel: 'default', temperature: 1,
    });
    expect(body).toEqual({
      model: 'deepseek-v4-pro', messages: helloMessages, stream: false,
    });
  });

  test('a configured output budget overrides the built-in one, or supplies one where none exists', async () => {
    const opus = {
      url: 'https://zhongkeyu.com', apiKey: 'k', provider: 'zhongkeyu',
      model: 'claude-opus-5-5', thinkingLevel: 'high', temperature: 1,
    };
    const lastBody = async (config) => { global.fetch.mockClear(); return bodyFor(config); };
    expect((await lastBody({ ...opus, maxTokens: 65536 })).max_tokens).toBe(65536);
    const plain = await lastBody({
      url: 'https://zhongkeyu.com', apiKey: 'k', provider: 'zhongkeyu',
      model: 'deepseek-v4-pro', thinkingLevel: 'default', temperature: 1, maxTokens: 16000,
    });
    expect(plain).toEqual(expect.objectContaining({ model: 'deepseek-v4-pro', max_tokens: 16000 }));
    // An unusable budget is ignored, so the built-in value still applies.
    for (const invalid of ['65536', 0, -1, Number.NaN]) {
      expect((await lastBody({ ...opus, maxTokens: invalid })).max_tokens).toBe(32768);
    }
  });

  test('vLLM Qwen3 sends enable_thinking and a token budget', async () => {
    const body = await bodyFor({
      url: '/vllm', apiKey: '', provider: 'vllm', model: 'qwen3.5-35b-a3b',
      thinkingLevel: 'high', temperature: 0.3,
    });
    expect(body.chat_template_kwargs).toEqual({ enable_thinking: true });
    expect(body.thinking_token_budget).toBe(16384);
    expect(body.temperature).toBe(0.3);
    expect(body).not.toHaveProperty('reasoning_effort');
  });

  test('vLLM Qwen3 Off disables thinking via the chat template', async () => {
    const body = await bodyFor({
      url: '/vllm', apiKey: '', provider: 'vllm', model: 'qwen3.5-35b-a3b',
      thinkingLevel: 'off',
    });
    expect(body).toEqual(expect.objectContaining({
      chat_template_kwargs: { enable_thinking: false },
    }));
    expect(body).not.toHaveProperty('thinking_token_budget');
  });

  test('DeepSeek V4 sends thinking.type plus reasoning_effort, no temperature while thinking', async () => {
    const body = await bodyFor({
      url: '/deepseek', apiKey: '', provider: 'deepseek', model: 'deepseek-v4-flash',
      thinkingLevel: 'low', temperature: 0.2,
    });
    expect(body.thinking).toEqual({ type: 'enabled' });
    expect(body.reasoning_effort).toBe('low');
    expect(body).not.toHaveProperty('temperature');
  });

  test('DeepSeek V4 Off restores temperature and disables thinking', async () => {
    const body = await bodyFor({
      url: '/deepseek', apiKey: '', provider: 'deepseek', model: 'deepseek-v4-flash',
      thinkingLevel: 'off', temperature: 0.2,
    });
    expect(body.thinking).toEqual({ type: 'disabled' });
    expect(body.temperature).toBe(0.2);
  });

  test('bare deepseek-flash withholds temperature at the default level (thinking is on upstream)', async () => {
    const body = await bodyFor({
      url: '/deepseek', apiKey: '', provider: 'deepseek', model: 'deepseek-flash',
      thinkingLevel: 'default', temperature: 0.2,
    });
    expect(body).not.toHaveProperty('thinking');
    expect(body).not.toHaveProperty('reasoning_effort');
    expect(body).not.toHaveProperty('temperature');
  });

  test('bare deepseek-flash sends thinking.enabled plus reasoning_effort and no temperature', async () => {
    const body = await bodyFor({
      url: '/deepseek', apiKey: '', provider: 'deepseek', model: 'deepseek-flash',
      thinkingLevel: 'high', temperature: 0.2,
    });
    expect(body.thinking).toEqual({ type: 'enabled' });
    expect(body.reasoning_effort).toBe('high');
    expect(body).not.toHaveProperty('temperature');
  });

  test('bare deepseek-flash Off disables thinking and restores temperature', async () => {
    const body = await bodyFor({
      url: '/deepseek', apiKey: '', provider: 'deepseek', model: 'deepseek-flash',
      thinkingLevel: 'off', temperature: 0.2,
    });
    expect(body.thinking).toEqual({ type: 'disabled' });
    expect(body.temperature).toBe(0.2);
  });

  describe('versioned DeepSeek V4 ids per gateway provider', () => {
    // New API gateways (zhongkeyu) forward top-level `thinking` and
    // `reasoning_effort` unchanged to DeepSeek-type channels, so every
    // gateway gets the DeepSeek-native fields.
    const routes = [
      ['zhongkeyu', '/zhongkeyu', '/v1', 'deepseek-v4.1-flash'],
      ['custom', 'https://gw.example.com', '/v1', 'deepseek-v4.1-flash'],
      ['openrouter', '/openrouter', '/api/v1', 'deepseek/deepseek-v4.1-flash'],
      ['siliconflow', '/siliconflow', '/v1', 'deepseek-ai/DeepSeek-V4.1-Flash'],
      ['deepseek', '/deepseek', '/v1', 'deepseek-v4.1-flash'],
    ];

    test.each(routes)('%s Off sends thinking.disabled and temperature', async (provider, url, apiPath, model) => {
      const body = await bodyFor({
        url, apiPath, apiKey: 'k', provider, model, thinkingLevel: 'off', temperature: 0.2,
      });
      expect(body.model).toBe(model);
      expect(body.thinking).toEqual({ type: 'disabled' });
      expect(body).not.toHaveProperty('reasoning_effort');
      expect(body.temperature).toBe(0.2);
    });

    test.each(routes)('%s High sends thinking.enabled plus effort and no temperature', async (provider, url, apiPath, model) => {
      const body = await bodyFor({
        url, apiPath, apiKey: 'k', provider, model, thinkingLevel: 'high', temperature: 0.2,
      });
      expect(body.thinking).toEqual({ type: 'enabled' });
      expect(body.reasoning_effort).toBe('high');
      expect(body).not.toHaveProperty('temperature');
    });

    test.each(routes)('%s Default sends no thinking fields and no temperature', async (provider, url, apiPath, model) => {
      const body = await bodyFor({
        url, apiPath, apiKey: 'k', provider, model, thinkingLevel: 'default', temperature: 0.2,
      });
      expect(body).not.toHaveProperty('thinking');
      expect(body).not.toHaveProperty('reasoning_effort');
      expect(body).not.toHaveProperty('temperature');
    });

    test('an unrecognised zhongkeyu DeepSeek id keeps the generic payload', async () => {
      const body = await bodyFor({
        url: '/zhongkeyu', apiPath: '/v1', apiKey: 'k', provider: 'zhongkeyu',
        model: 'deepseek-v41-flash', thinkingLevel: 'off', temperature: 0.2,
      });
      // The generic profile has no Off option, so nothing can disable thinking.
      expect(body).not.toHaveProperty('thinking');
      expect(body).not.toHaveProperty('reasoning_effort');
      expect(body.temperature).toBe(0.2);
    });
  });

  test('GLM-5.2 maps canonical levels to thinking + effort', async () => {
    const body = await bodyFor({
      url: '/glm', apiPath: '/api/paas/v4', apiKey: 'k', provider: 'glm', model: 'glm-5.2',
      thinkingLevel: 'xhigh', temperature: 1.2,
    });
    expect(body.thinking).toEqual({ type: 'enabled' });
    expect(body.reasoning_effort).toBe('xhigh');
    expect(body.temperature).toBe(1.2);
  });

  test('GLM 4.x exposes only the thinking toggle', async () => {
    const body = await bodyFor({
      url: '/glm', apiPath: '/api/paas/v4', apiKey: 'k', provider: 'glm', model: 'glm-4.6',
      thinkingLevel: 'on',
    });
    expect(body.thinking).toEqual({ type: 'enabled' });
    expect(body).not.toHaveProperty('reasoning_effort');
  });

  test('Kimi K3 sends top-level reasoning_effort and no temperature', async () => {
    const body = await bodyFor({
      url: '/kimi', apiKey: 'k', provider: 'kimi', model: 'kimi-k3',
      thinkingLevel: 'max', temperature: 0.7,
    });
    expect(body.reasoning_effort).toBe('max');
    expect(body).not.toHaveProperty('temperature');
  });

  test('Kimi K2.6 uses the thinking toggle, unsupported legacy values resolve safely', async () => {
    const body = await bodyFor({
      url: '/kimi', apiKey: 'k', provider: 'kimi', model: 'kimi-k2.6',
      thinkingLevel: 'medium',
    });
    // 'medium' is not a K2.6 level: resolves to the profile default, which
    // sends no thinking field at all.
    expect(body).not.toHaveProperty('thinking');
    expect(body).not.toHaveProperty('reasoning_effort');
  });

  test('MiniMax M3 adaptive sends the adaptive toggle and reasoning split', async () => {
    const body = await bodyFor({
      url: '/minimax', apiKey: 'k', provider: 'minimax', model: 'MiniMax-M3',
      thinkingLevel: 'adaptive',
    });
    expect(body.thinking).toEqual({ type: 'adaptive' });
    expect(body.reasoning_split).toBe(true);
  });

  test('Ollama GPT-OSS explicit levels send reasoning_effort', async () => {
    const body = await bodyFor({
      url: '/ollama', apiKey: '', provider: 'ollama', model: 'gpt-oss:20b',
      thinkingLevel: 'medium',
    });
    expect(body.reasoning_effort).toBe('medium');
    expect(body.temperature).toBe(1);
  });

  test('unknown models keep generic behavior', async () => {
    const body = await bodyFor({
      url: '/custom', apiKey: '', provider: 'custom', model: 'some-future-model',
      thinkingLevel: 'high', temperature: 0.9,
    });
    expect(body.reasoning_effort).toBe('high');
    expect(body.temperature).toBe(0.9);
    expect(body).not.toHaveProperty('thinking');
  });

  test('a gateway model id that names a known upstream model uses that profile', async () => {
    const body = await bodyFor({
      url: '/zhongkeyu', apiKey: 'k', provider: 'zhongkeyu', model: 'glm-5.3-flash',
      thinkingLevel: 'low',
    });
    expect(body.thinking).toEqual({ type: 'enabled' });
    expect(body.reasoning_effort).toBe('low');
  });

  test('OpenAI GPT-5.6 sends reasoning_effort and omits temperature while reasoning', async () => {
    const body = await bodyFor({
      url: '/openai', apiKey: 'k', provider: 'openai', model: 'gpt-5.6',
      thinkingLevel: 'xhigh', temperature: 0.4,
    });
    expect(body.reasoning_effort).toBe('xhigh');
    expect(body).not.toHaveProperty('temperature');
  });

  test('OpenAI GPT-5.1 at none disables reasoning and restores temperature', async () => {
    const body = await bodyFor({
      url: '/openai', apiKey: 'k', provider: 'openai', model: 'gpt-5.1',
      thinkingLevel: 'none', temperature: 0.4,
    });
    expect(body.reasoning_effort).toBe('none');
    expect(body.temperature).toBe(0.4);
  });

  test('OpenAI GPT-4o has no reasoning dial and keeps temperature', async () => {
    const body = await bodyFor({
      url: '/openai', apiKey: 'k', provider: 'openai', model: 'gpt-4o',
      thinkingLevel: 'high', temperature: 1.3,
    });
    expect(body).not.toHaveProperty('reasoning_effort');
    expect(body.temperature).toBe(1.3);
  });
});

// ============================================================================
// Anthropic Messages API transport (claude provider)
// ============================================================================

describe('output truncation diagnostics', () => {
  const OPUS = {
    url: 'https://zhongkeyu.com', apiKey: 'k', provider: 'zhongkeyu',
    model: 'claude-opus-5-5', thinkingLevel: 'high', temperature: 1,
  };
  const truncated = (usage) => ({
    ok: true,
    json: async () => ({
      choices: [{ message: { content: 'half' }, finish_reason: 'length' }],
      ...(usage ? { usage } : {}),
    }),
  });

  beforeEach(() => {
    global.fetch = jest.fn();
    jest.useFakeTimers();
  });

  afterEach(() => {
    global.fetch = undefined;
    jest.useRealTimers();
  });

  /** Sends once and returns the rejection, after letting any permitted retry run. */
  async function rejection(config, response) {
    global.fetch.mockResolvedValue(response);
    const outcome = sendMessages(config, [{ role: 'user', content: 'Hi' }])
      .then(() => null, (error) => error);
    await jest.advanceTimersByTimeAsync(0);
    const afterFirstAttempt = global.fetch.mock.calls.length;
    await jest.advanceTimersByTimeAsync(5000);
    return { error: await outcome, afterFirstAttempt };
  }

  test('a reply that used the whole budget reports the budget and the thinking share', async () => {
    const { error, afterFirstAttempt } = await rejection(OPUS, truncated({
      completion_tokens: 32700, completion_tokens_details: { reasoning_tokens: 32100 },
    }));
    // A few uncounted tokens in the final chunk do not turn an exhausted
    // budget into an early stop.
    expect(error.message).toBe(
      'LLM output truncated (finish_reason=length): the response used all 32768 output tokens allowed by '
      + 'max_tokens (32100 of them thinking). Thinking and the answer share this budget. Raise Max output '
      + 'tokens in Settings or choose a lower thinking level. Reduce the scope and retry.'
    );
    expect(error).toMatchObject({ outputTruncated: true, retryable: false, maxTokens: 32768, completionTokens: 32700 });
    expect(afterFirstAttempt).toBe(1);
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  test('a reply cut off short of the requested budget is re-requested once, then reports the shortfall', async () => {
    const { error, afterFirstAttempt } = await rejection(OPUS, truncated({ completion_tokens: 4096 }));
    expect(error.message).toBe(
      'LLM output truncated (finish_reason=length): the backend stopped after 4096 output tokens, short of the '
      + '32768 requested (max_tokens). The provider may cap output below the requested budget, or the generation '
      + 'was interrupted. Retry; if it repeats, lower the thinking level.'
    );
    expect(error).toMatchObject({
      outputTruncated: true, retryable: true, maxTokens: 32768, completionTokens: 4096,
      retryReason: 'output stopped short of its token budget',
    });
    // One more attempt only: a provider cap would otherwise repeat the wait.
    expect(afterFirstAttempt).toBe(1);
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  test('a reply that recovers on the second attempt resolves normally', async () => {
    global.fetch.mockResolvedValueOnce(truncated({ completion_tokens: 4096 })).mockResolvedValue({
      ok: true,
      json: async () => ({ choices: [{ message: { content: 'whole' }, finish_reason: 'stop' }] }),
    });
    const outcome = sendMessages(OPUS, [{ role: 'user', content: 'Hi' }]);
    await jest.advanceTimersByTimeAsync(5000);
    await expect(outcome).resolves.toBe('whole');
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  test('without token usage the stop cannot be judged, so the reply is not re-requested', async () => {
    const { error, afterFirstAttempt } = await rejection(OPUS, truncated());
    expect(error.message).toBe(
      'LLM output truncated (finish_reason=length): the response ended at an output token limit (max_tokens 32768; '
      + 'the backend reported no token usage). Thinking and the answer share this budget. Raise Max output tokens '
      + 'in Settings or choose a lower thinking level. Reduce the scope and retry.'
    );
    expect(error).toMatchObject({ outputTruncated: true, retryable: false, completionTokens: null });
    expect(afterFirstAttempt).toBe(1);
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  test('a provider default limit points at the Max output tokens setting', async () => {
    const { error, afterFirstAttempt } = await rejection(
      { url: 'https://zhongkeyu.com', apiKey: 'k', provider: 'zhongkeyu', model: 'deepseek-v4-pro' },
      truncated({ completion_tokens: 8192 })
    );
    expect(error.message).toBe(
      'LLM output truncated (finish_reason=length): the backend stopped after 8192 output tokens; Claric sent no '
      + 'max_tokens, so the provider\'s default limit applied. Set Max output tokens in Settings, choose a lower '
      + 'thinking level, or reduce the scope and retry.'
    );
    expect(error).toMatchObject({ outputTruncated: true, retryable: false, maxTokens: undefined, completionTokens: 8192 });
    expect(afterFirstAttempt).toBe(1);
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });
});

describe('Anthropic transport (claude provider)', () => {
  let realAbortController;
  const CLAUDE = {
    url: '/claude', apiKey: 'sk-ant-test', provider: 'claude', model: 'claude-sonnet-4-6',
  };

  beforeEach(() => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        stop_reason: 'end_turn',
        content: [
          { type: 'thinking', thinking: 'hmm' },
          { type: 'text', text: 'Hello ' },
          { type: 'text', text: 'there' },
        ],
      }),
    });
    realAbortController = global.AbortController;
    global.AbortController = jest.fn().mockImplementation(() => ({
      signal: 'mock-signal',
      abort: jest.fn()
    }));
    jest.useFakeTimers();
  });

  afterEach(() => {
    global.fetch = undefined;
    global.AbortController = realAbortController;
    jest.useRealTimers();
  });

  test('posts to /v1/messages with Anthropic auth headers', async () => {
    await sendMessages(CLAUDE, [{ role: 'user', content: 'Hi' }]);
    const [url, init] = global.fetch.mock.calls[0];
    expect(url).toBe('/claude/v1/messages');
    expect(init.headers['x-api-key']).toBe('sk-ant-test');
    expect(init.headers['anthropic-version']).toBe('2023-06-01');
    expect(init.headers['anthropic-dangerous-direct-browser-access']).toBe('true');
    expect(init.headers.Authorization).toBeUndefined();
  });

  test('translates system messages, defaults max_tokens, and concatenates text blocks', async () => {
    const result = await sendMessages(CLAUDE, [
      { role: 'system', content: 'You edit documents.' },
      { role: 'user', content: 'Hi' },
    ]);
    expect(result).toBe('Hello there');
    const body = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(body.system).toContain('You edit documents.\n\nClaric runtime context');
    expect(body.messages).toEqual([{ role: 'user', content: 'Hi' }]);
    expect(body.max_tokens).toBe(16384);
    expect(body.stream).toBe(false);
    expect(body).not.toHaveProperty('output_config');
  });

  test('sends output_config.effort for effort-era models', async () => {
    await sendMessages({ ...CLAUDE, thinkingLevel: 'low' }, [{ role: 'user', content: 'Hi' }]);
    const body = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(body.output_config).toEqual({ effort: 'low' });
    expect(body).not.toHaveProperty('thinking');
  });

  test('xhigh effort raises the max_tokens headroom', async () => {
    await sendMessages({ ...CLAUDE, model: 'claude-opus-4-7', thinkingLevel: 'xhigh' },
      [{ role: 'user', content: 'Hi' }]);
    const body = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(body.output_config).toEqual({ effort: 'xhigh' });
    expect(body.max_tokens).toBe(65536);
  });

  test('budget-era models send thinking budgets and no temperature', async () => {
    await sendMessages({
      ...CLAUDE, model: 'claude-opus-4-5', thinkingLevel: 'high', temperature: 0.5,
    }, [{ role: 'user', content: 'Hi' }]);
    const body = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(body.thinking).toEqual({ type: 'enabled', budget_tokens: 16384 });
    // budget + answer floor: 16384 + 8192
    expect(body.max_tokens).toBe(24576);
    expect(body).not.toHaveProperty('temperature');
  });

  test('clamps temperature to the Anthropic 0-1 range', async () => {
    await sendMessages({ ...CLAUDE, thinkingLevel: 'off', temperature: 1.8 },
      [{ role: 'user', content: 'Hi' }]);
    const body = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(body.temperature).toBe(1);
    expect(body.thinking).toEqual({ type: 'disabled' });
  });

  test('translates image_url parts into Anthropic image blocks', async () => {
    const dataUrl = 'data:image/png;base64,QUJD';
    await sendMessages(CLAUDE, [{
      role: 'user',
      content: [
        { type: 'text', text: 'What is this?' },
        { type: 'image_url', image_url: { url: dataUrl } },
        { type: 'image_url', image_url: { url: 'https://example.com/pic.png' } },
      ],
    }]);
    const body = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(body.messages[0].content).toEqual([
      { type: 'text', text: 'What is this?' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } },
      { type: 'image', source: { type: 'url', url: 'https://example.com/pic.png' } },
    ]);
  });

  test('rejects stop_reason=max_tokens as truncated', async () => {
    global.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({ stop_reason: 'max_tokens', content: [{ type: 'text', text: 'half' }] }),
    });
    await expect(sendMessages(CLAUDE, [{ role: 'user', content: 'Hi' }]))
      .rejects.toThrow(/truncated/);
  });

  test('a configured output budget replaces the Anthropic default', async () => {
    await sendMessages({ ...CLAUDE, maxTokens: 32768 }, [{ role: 'user', content: 'Hi' }]);
    expect(JSON.parse(global.fetch.mock.calls[0][1].body).max_tokens).toBe(32768);
  });

  test('reports the budget a truncated reply used up and does not re-request it', async () => {
    global.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        stop_reason: 'max_tokens', content: [{ type: 'text', text: 'half' }], usage: { output_tokens: 16384 },
      }),
    });
    const error = await sendMessages(CLAUDE, [{ role: 'user', content: 'Hi' }]).catch((err) => err);
    expect(error.message).toContain('the response used all 16384 output tokens allowed by max_tokens');
    expect(error).toMatchObject({ outputTruncated: true, retryable: false, maxTokens: 16384 });
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  test('an explicit apiFormat dispatches without the provider id', async () => {
    await sendMessages({ url: 'https://relay.example.com', apiKey: 'k', apiFormat: 'anthropic', model: 'claude-x' },
      [{ role: 'user', content: 'Hi' }]);
    const [url, init] = global.fetch.mock.calls[0];
    expect(url).toBe('https://relay.example.com/v1/messages');
    expect(init.headers['x-api-key']).toBe('k');
  });

  test('testConnection uses Anthropic headers against /v1/models', async () => {
    global.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({ data: [{ id: 'claude-sonnet-4-6' }], has_more: false }),
    });
    const result = await testConnection(CLAUDE);
    expect(result.models).toEqual([{ id: 'claude-sonnet-4-6' }]);
    const [url, init] = global.fetch.mock.calls[0];
    expect(url).toBe('/claude/v1/models');
    expect(init.headers['x-api-key']).toBe('sk-ant-test');
    expect(init.headers.Authorization).toBeUndefined();
  });
});

describe('Gemini (Google AI Studio) OpenAI-compatible transport', () => {
  const GEMINI = {
    provider: 'gemini',
    url: 'https://generativelanguage.googleapis.com',
    apiPath: '/v1beta/openai',
    apiKey: 'AQ.AbTestAuthKey123',
    model: 'gemini-3.8-flash',
    maxRetries: 0,
  };

  beforeEach(() => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ choices: [{ message: { content: 'Hello from Gemini' } }] }),
    });
  });

  test('routes to /v1beta/openai/chat/completions with Bearer AQ. auth key', async () => {
    const reply = await sendMessages(
      { ...GEMINI, thinkingLevel: 'high', temperature: 0.7 },
      [{ role: 'user', content: 'Hi' }]
    );
    expect(reply).toBe('Hello from Gemini');
    const [url, init] = global.fetch.mock.calls[0];
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');
    expect(init.headers.Authorization).toBe('Bearer AQ.AbTestAuthKey123');
    const body = JSON.parse(init.body);
    expect(body.model).toBe('gemini-3.8-flash');
    expect(body.reasoning_effort).toBe('high');
    expect(body.temperature).toBe(0.7);
  });

  test('unwraps Google AI Studio array error envelopes cleanly', async () => {
    global.fetch.mockResolvedValue({
      ok: false,
      status: 400,
      statusText: '',
      text: async () => JSON.stringify([{
        error: { code: 400, message: 'Invalid Auth key.', status: 'INVALID_ARGUMENT' },
      }]),
    });
    await expect(sendMessages(GEMINI, [{ role: 'user', content: 'Hi' }]))
      .rejects.toThrow('HTTP 400: Invalid Auth key. [INVALID_ARGUMENT]');
  });

  test('testConnection strips Google models/ prefix from /v1beta/openai/models', async () => {
    global.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        object: 'list',
        data: [
          { id: 'models/gemini-3.8-flash', owned_by: 'google' },
          { id: 'gemini-4-hydrogen', owned_by: 'google' },
          { id: 'models/custom-non-google', owned_by: 'other' },
        ],
      }),
    });
    const result = await testConnection(GEMINI);
    expect(result.models).toEqual([
      { id: 'gemini-3.8-flash' },
      { id: 'gemini-4-hydrogen' },
      { id: 'models/custom-non-google' },
    ]);
    const [url, init] = global.fetch.mock.calls[0];
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/openai/models');
    expect(init.headers.Authorization).toBe('Bearer AQ.AbTestAuthKey123');
  });
});
