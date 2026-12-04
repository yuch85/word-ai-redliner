const http = require('node:http');
const { JSDOM } = require('jsdom');

jest.mock('../src/lib/comment-extractor.js', () => ({
  ...jest.requireActual('../src/lib/comment-extractor.js'),
  extractDocumentStructured: jest.fn(),
}));

const dom = new JSDOM('<div id="chatMessages"></div><div id="welcome"></div>', {
  url: 'http://localhost',
});
global.window = dom.window;
global.document = dom.window.document;
global.localStorage = dom.window.localStorage;

const { createConversation } = require('../src/taskpane/conversation.js');
const chatView = require('../src/taskpane/ui/chat-view.js');
const { saveSession, loadSession } = require('../src/taskpane/sessions.js');
const { extractDocumentStructured } = require('../src/lib/comment-extractor.js');

function textOf(message) {
  return typeof message.content === 'string' ? message.content
    : message.content.filter((part) => part.type === 'text').map((part) => part.text).join('\n');
}

function conversationMessages(body, provider) {
  if (provider === 'claude') {
    expect(body.system).toContain('Claric runtime context');
    return body.messages;
  }
  expect(body.messages[0].role).toBe('system');
  expect(textOf(body.messages[0])).toContain('Claric runtime context');
  return body.messages.slice(1);
}

describe('conversation submit to HTTP request continuity', () => {
  let server;
  let url;
  let requests;
  let streamResponses;
  let delayedReceived;
  let delayedClosed;

  beforeAll(async () => {
    server = http.createServer(async (request, response) => {
      let raw = '';
      for await (const chunk of request) raw += chunk;
      const body = JSON.parse(raw);
      requests.push(body);
      if (textOf(body.messages[body.messages.length - 1]).includes('DELAYED-OLD-TURN')) {
        response.on('close', () => delayedClosed?.());
        delayedReceived?.(response);
        return;
      }
      const lastMessage = textOf(body.messages[body.messages.length - 1]);
      const isPlanner = body.messages[0]?.role === 'system' && body.messages[0].content.includes('OUTPUT CONTRACT')
        || lastMessage.includes('The plan was invalid or missed requirements.');
      const isReview = lastMessage.includes('"originalRequest":"The second one, please"');
      const answer = isPlanner
        ? JSON.stringify({ requirements: [{ id: 'r1', kind: 'action', outcome: 'answer', text: 'Explain the second recommendation' }],
          tasks: [{ taskId: 't1', type: 'qa', instruction: 'Explain the second ALPHA-27 recommendation.', covers: ['r1'], dependsOn: [] }], unsupported: [] })
        : isReview
          ? JSON.stringify({ complete: true, unsupportedAccurate: true, checks: [{ requirementId: 'r1', represented: true }], missing: [], invented: [] })
          : `Answer ${requests.length}: proposal reference ALPHA-27.`;
      const anthropic = request.url.endsWith('/messages');
      if (!streamResponses || body.stream === false) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(anthropic
          ? { content: [{ type: 'text', text: answer }], stop_reason: 'end_turn' }
          : { choices: [{ message: { content: answer }, finish_reason: 'stop' }] }));
        return;
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      if (anthropic) {
        response.write(`data: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: answer } })}\n\n`);
        response.end('data: {"type":"message_stop"}\n\n');
      } else {
        response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: answer } }] })}\n\n`);
        response.end('data: [DONE]\n\n');
      }
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${server.address().port}`;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    dom.window.close();
    delete global.window;
    delete global.document;
    delete global.localStorage;
    delete global.Word;
  });

  beforeEach(() => {
    requests = [];
    localStorage.clear();
    document.body.innerHTML = '<div id="chatMessages"></div><div id="welcome"></div>';
    chatView.initChatView();
    chatView.clearChat();
    extractDocumentStructured.mockImplementation(async () => `FRESH-DOCUMENT-${requests.length + 1}`);
    global.Word = {
      run: async (callback) => callback({
        sync: async () => {},
        document: { getSelection: () => ({ text: '', load: () => {}, paragraphs: { items: [], load: () => {} } }) },
      }),
    };
  });

  test.each([
    ['openai', true], ['openai', false], ['claude', true], ['claude', false],
  ])('%s retains three turns and restored history (SSE: %s)', async (provider, streaming) => {
    streamResponses = streaming;
    const appState = {
      config: { backend: provider, providers: { [provider]: { url, model: 'test-model', apiPath: '/v1' } } },
      promptManager: { getPrompts: () => [], getActivePrompt: () => null },
    };
    const log = jest.fn();
    const conversation = createConversation({
      appState,
      view: { ...chatView, renderWelcome: chatView.showWelcome },
      input: { setProcessing: () => {}, setValue: () => {}, focus: () => {} },
      log,
      getSelectionText: async () => '',
      onTurnCommitted: (session) => {
        if (session?.messages.length) saveSession(session.messages, { id: session.id });
      },
    });
    const questions = [
      'What are your two recommendations for project ALPHA-27?',
      'What was your second recommendation?',
      'How does that relate to my first question?',
    ];
    for (const question of questions) await conversation.submit(question);

    expect(log.mock.calls.filter(([, level]) => level === 'error')).toEqual([]);
    expect(requests).toHaveLength(3);
    expect(conversationMessages(requests[0], provider)).toHaveLength(1);
    expect(conversationMessages(requests[1], provider).map((message) => message.role)).toEqual(['user', 'assistant', 'user']);
    const third = conversationMessages(requests[2], provider);
    expect(third.map((message) => message.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user']);
    expect(textOf(third[0])).toBe(questions[0]);
    expect(textOf(third[1])).toContain('Answer 1: proposal reference ALPHA-27.');
    expect(textOf(third[2])).toBe(questions[1]);
    expect(textOf(third[3])).toContain('Answer 2: proposal reference ALPHA-27.');
    expect(textOf(third[4])).toContain(questions[2]);
    expect(third.filter((message) => textOf(message).includes(questions[2]))).toHaveLength(1);
    expect(JSON.stringify(third)).not.toContain('FRESH-DOCUMENT-1');
    expect(JSON.stringify(third)).not.toContain('FRESH-DOCUMENT-2');
    expect(textOf(third[4])).toContain('FRESH-DOCUMENT-3');

    const storedId = chatView.getCurrentSession().id;
    expect(loadSession(storedId).messages).toHaveLength(6);
    conversation.newChat();
    await conversation.submit('What is the topic of this new conversation?');
    expect(conversationMessages(requests[3], provider)).toHaveLength(1);
    expect(JSON.stringify(requests[3])).not.toContain('ALPHA-27');

    conversation.newChat();
    chatView.setCurrentSession(loadSession(storedId));
    await conversation.submit('What did we decide about ALPHA-27 earlier?');
    const restored = conversationMessages(requests[4], provider);
    expect(restored.map((message) => message.role))
      .toEqual(['user', 'assistant', 'user', 'assistant', 'user', 'assistant', 'user']);
    expect(textOf(restored[0])).toBe(questions[0]);
    expect(textOf(restored[5])).toContain('Answer 3:');
    expect(JSON.stringify(requests[4])).not.toContain('topic of this new conversation');
    expect(chatView.getCurrentSession().id).toBe(storedId);
  });

  test('switching during HTTP cancels the old transport and keeps restored history isolated', async () => {
    streamResponses = true;
    const conversation = createConversation({
      appState: {
        config: { backend: 'openai', providers: { openai: { url, model: 'test-model', apiPath: '/v1' } } },
        promptManager: { getPrompts: () => [], getActivePrompt: () => null },
      },
      view: { ...chatView, renderWelcome: chatView.showWelcome },
      input: { setProcessing: () => {}, setValue: () => {}, focus: () => {} },
      log: jest.fn(),
      getSelectionText: async () => '',
      onTurnCommitted: (session) => {
        if (session?.messages.length) saveSession(session.messages, { id: session.id });
      },
    });
    const restored = saveSession([
      { role: 'user', text: 'Earlier RESTORED-TOPIC question' },
      { role: 'assistant', text: 'Earlier RESTORED-TOPIC answer' },
    ], { id: 'restored-target' });
    const received = new Promise((resolve) => { delayedReceived = resolve; });
    const closed = new Promise((resolve) => { delayedClosed = resolve; });
    const pending = conversation.submit('What about DELAYED-OLD-TURN?');
    const oldResponse = await received;
    const oldId = chatView.getCurrentSession().id;
    conversation.newChat();
    chatView.setCurrentSession(restored);
    await pending;
    await closed;
    expect(oldResponse.destroyed).toBe(true);
    expect(chatView.getCurrentSession().messages).toHaveLength(2);
    expect(loadSession(oldId).messages).toHaveLength(1);
    expect(loadSession(restored.id).messages).toHaveLength(2);
    await conversation.submit('What was my RESTORED-TOPIC question?');
    expect(requests).toHaveLength(2);
    const messages = conversationMessages(requests[1], 'openai');
    expect(messages.map((message) => message.role)).toEqual(['user', 'assistant', 'user']);
    expect(textOf(messages[0])).toBe('Earlier RESTORED-TOPIC question');
    expect(textOf(messages[1])).toBe('Earlier RESTORED-TOPIC answer');
    expect(JSON.stringify(requests[1])).not.toContain('DELAYED-OLD-TURN');
    expect(loadSession(restored.id).messages).toHaveLength(4);
    delayedReceived = null;
    delayedClosed = null;
  });

  test('a referential follow-up reaches both the planner and its executor with prior turns', async () => {
    streamResponses = true;
    const conversation = createConversation({
      appState: {
        config: { backend: 'openai', providers: { openai: { url, model: 'test-model', apiPath: '/v1' } } },
        promptManager: { getPrompts: () => [], getActivePrompt: () => null },
      },
      view: { ...chatView, renderWelcome: chatView.showWelcome },
      input: { setProcessing: () => {}, setValue: () => {}, focus: () => {} },
      log: jest.fn(),
      getSelectionText: async () => '',
    });
    await conversation.submit('What are your recommendations for ALPHA-27?');
    await conversation.submit('The second one, please');
    expect(requests).toHaveLength(4);
    const planner = requests[1].messages;
    expect(planner.map((message) => message.role)).toEqual(['system', 'user']);
    expect(textOf(planner[0])).toContain('OUTPUT CONTRACT');
    const planningInput = JSON.parse(textOf(planner[1]));
    expect(planningInput.originalRequest).toBe('The second one, please');
    expect(planningInput.requestContext).toHaveLength(2);
    expect(planningInput.requestContext[0].content).toBe('What are your recommendations for ALPHA-27?');
    expect(planningInput.requestContext[1].content).toContain('Answer 1: proposal reference ALPHA-27.');
    expect(textOf(requests[2].messages.at(-1))).toContain('originalRequest');
    expect(requests[2].stream).toBe(false);
    const executor = conversationMessages(requests[3], 'openai');
    expect(executor.slice(0, 2).map((message) => message.role)).toEqual(['user', 'assistant']);
    expect(textOf(executor[0])).toBe('What are your recommendations for ALPHA-27?');
    expect(textOf(executor[1])).toContain('Answer 1: proposal reference ALPHA-27.');
    expect(textOf(executor.at(-1))).toContain('Explain the second ALPHA-27 recommendation.');
    expect(chatView.getCurrentSession().messages).toHaveLength(4);
  });

  test.each(['openai', 'claude'])('%s preserves role order on non-streaming transport', async (provider) => {
    const { sendMessages } = require('../src/lib/llm-client.js');
    streamResponses = false;
    const messages = [
      { role: 'system', content: 'Current trusted persona' },
      { role: 'user', content: 'Remember project ALPHA-27' },
      { role: 'assistant', content: 'I will refer to ALPHA-27.' },
      { role: 'user', content: 'Which project did I mention?' },
    ];
    const reply = await sendMessages({ url, provider, apiPath: '/v1', model: 'test-model' }, messages);
    expect(reply).toContain('ALPHA-27');
    const wire = requests[0];
    const conversation = conversationMessages(wire, provider);
    expect(conversation.map((message) => message.role)).toEqual(['user', 'assistant', 'user']);
    expect(conversation.map(textOf)).toEqual(messages.slice(1).map(textOf));
    const system = provider === 'claude' ? wire.system : textOf(wire.messages[0]);
    expect(system).toContain('Current trusted persona\n\nClaric runtime context');
  });
});
