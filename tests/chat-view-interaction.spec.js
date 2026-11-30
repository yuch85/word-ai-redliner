/** @jest-environment jsdom */

/**
 * Chat view interaction: follow-the-stream scrolling with the "jump to
 * latest" button, per-message Copy / Edit / Retry actions (live and restored
 * from history), and the live "Working… Ns" timer.
 */

jest.mock('../src/taskpane/ui/clipboard.js', () => ({ copyText: jest.fn(async () => {}) }));
const { copyText } = require('../src/taskpane/ui/clipboard.js');
const chatView = require('../src/taskpane/ui/chat-view.js');

const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function setupDom() {
  document.body.innerHTML = `
    <div class="chat-scroll-region">
      <main id="chatMessages"><div id="welcome"></div></main>
      <button id="jumpToLatestBtn" hidden></button>
    </div>
    <textarea id="chatInput"></textarea>`;
  chatView.clearSessionMessages();
  chatView.setMessageActionHandlers({});
  chatView.initChatView();
  return document.getElementById('chatMessages');
}

/** jsdom has no layout; give the list real scroll metrics. */
function mockScroll(el, { scrollHeight = 2000, clientHeight = 400 } = {}) {
  Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => scrollHeight });
  Object.defineProperty(el, 'clientHeight', { configurable: true, value: clientHeight });
}

function scrollTo(el, top) {
  el.scrollTop = top;
  el.dispatchEvent(new Event('scroll'));
}

afterEach(() => {
  jest.useRealTimers();
  copyText.mockClear();
});

describe('follow-the-stream scrolling', () => {
  test('streaming keeps the view pinned while the reader is at the bottom', async () => {
    const list = setupDom();
    mockScroll(list);
    const msg = chatView.createAssistantMessage();
    msg.appendLogLine('step');
    await nextFrame();
    expect(list.scrollTop).toBe(2000);
    expect(document.getElementById('jumpToLatestBtn').hidden).toBe(true);
    expect(chatView.isFollowingLatest()).toBe(true);
  });

  test('scrolling up stops the follow and shows the jump button', async () => {
    const list = setupDom();
    mockScroll(list);
    const msg = chatView.createAssistantMessage();
    await nextFrame();
    scrollTo(list, 300);
    expect(chatView.isFollowingLatest()).toBe(false);
    const jump = document.getElementById('jumpToLatestBtn');
    expect(jump.hidden).toBe(false);

    msg.appendLogLine('more output');
    msg.setStatus('Still working');
    await nextFrame();
    expect(list.scrollTop).toBe(300);
    expect(jump.hidden).toBe(false);
  });

  test('the jump button re-engages the follow and focuses the composer', async () => {
    const list = setupDom();
    mockScroll(list);
    chatView.createAssistantMessage();
    await nextFrame();
    scrollTo(list, 100);
    document.getElementById('jumpToLatestBtn').click();
    await nextFrame();
    expect(list.scrollTop).toBe(2000);
    expect(chatView.isFollowingLatest()).toBe(true);
    expect(document.getElementById('jumpToLatestBtn').hidden).toBe(true);
    expect(document.activeElement.id).toBe('chatInput');
  });

  test('a smooth jump ignores its own intermediate scroll events, not the reader\'s', () => {
    const list = setupDom();
    mockScroll(list);
    list.scrollTo = jest.fn();
    scrollTo(list, 200);
    document.getElementById('jumpToLatestBtn').click();
    expect(list.scrollTo).toHaveBeenCalledWith({ top: 2000, behavior: 'smooth' });
    scrollTo(list, 900); // animation frame
    expect(chatView.isFollowingLatest()).toBe(true);
    expect(document.getElementById('jumpToLatestBtn').hidden).toBe(true);
    list.dispatchEvent(new Event('wheel')); // the reader takes over mid-animation
    scrollTo(list, 700);
    expect(chatView.isFollowingLatest()).toBe(false);
    expect(document.getElementById('jumpToLatestBtn').hidden).toBe(false);
  });

  test('a new request always scrolls to the bottom, even when scrolled up', async () => {
    const list = setupDom();
    mockScroll(list);
    chatView.createAssistantMessage();
    await nextFrame();
    scrollTo(list, 0);
    chatView.addUserMessage('next question');
    await nextFrame();
    expect(list.scrollTop).toBe(2000);
    expect(chatView.isFollowingLatest()).toBe(true);
  });

  test('scrolling back near the bottom resumes the follow', () => {
    const list = setupDom();
    mockScroll(list);
    scrollTo(list, 200);
    expect(chatView.isFollowingLatest()).toBe(false);
    scrollTo(list, 1570); // 30px from the bottom
    expect(chatView.isFollowingLatest()).toBe(true);
    expect(document.getElementById('jumpToLatestBtn').hidden).toBe(true);
  });
});

describe('user message actions', () => {
  test('Copy copies the literal request and confirms in place', async () => {
    jest.useFakeTimers();
    setupDom();
    chatView.addUserMessage('Tighten **this** paragraph');
    const bubble = document.querySelector('.chat-message-user');
    // Action buttons are icon-only, so the bubble text stays the request.
    expect(bubble.textContent).toBe('Tighten **this** paragraph');
    const copy = bubble.querySelector('.msg-action-btn[data-action="copy"]');
    expect(copy.getAttribute('aria-label')).toBe('Copy request');
    copy.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(copyText).toHaveBeenCalledWith('Tighten **this** paragraph');
    expect(copy.getAttribute('aria-label')).toBe('Copied');
    expect(copy.classList.contains('is-confirmed')).toBe(true);
    jest.advanceTimersByTime(1500);
    expect(copy.getAttribute('aria-label')).toBe('Copy request');
  });

  test('a failed copy reports the failure', async () => {
    copyText.mockRejectedValueOnce(new Error('no clipboard'));
    setupDom();
    chatView.addUserMessage('text');
    const copy = document.querySelector('.msg-action-btn[data-action="copy"]');
    copy.click();
    await flush();
    expect(copy.getAttribute('aria-label')).toBe('Copy failed');
    expect(copy.classList.contains('is-failed')).toBe(true);
  });

  test('Edit appears only when wired and hands the request back', () => {
    setupDom();
    chatView.addUserMessage('first');
    expect(document.querySelector('[data-action="edit"]')).toBeNull();

    const onEdit = jest.fn();
    chatView.setMessageActionHandlers({ onEdit });
    chatView.addUserMessage('second');
    const bubbles = document.querySelectorAll('.chat-message-user');
    bubbles[1].querySelector('[data-action="edit"]').click();
    expect(onEdit).toHaveBeenCalledWith('second');
  });

  test('restored user bubbles get the same actions', () => {
    setupDom();
    const onEdit = jest.fn();
    chatView.setMessageActionHandlers({ onEdit });
    chatView.renderHistory([{ id: 'm-0', role: 'user', text: 'old request', ts: '2026-01-01T00:00:00.000Z' }]);
    const bubble = document.querySelector('.chat-message-user');
    expect(bubble.textContent).toBe('old request');
    bubble.querySelector('[data-action="edit"]').click();
    expect(onEdit).toHaveBeenCalledWith('old request');
  });
});

describe('assistant message actions', () => {
  test('a finished answer offers Copy of its Markdown source, no Retry', async () => {
    setupDom();
    chatView.setMessageActionHandlers({ onRetry: jest.fn() });
    chatView.addUserMessage('summarize');
    const msg = chatView.createAssistantMessage();
    msg.setText('## Summary\n- point');
    expect(msg.el.querySelector('.msg-actions')).toBeNull();
    msg.finalizeForHistory();
    const copy = msg.el.querySelector('[data-action="copy"]');
    expect(copy.getAttribute('aria-label')).toBe('Copy answer');
    expect(msg.el.querySelector('[data-action="retry"]')).toBeNull();
    copy.click();
    await flush();
    expect(copyText).toHaveBeenCalledWith('## Summary\n- point');
  });

  test('an errored answer offers Retry with the original request', () => {
    setupDom();
    const onRetry = jest.fn();
    chatView.setMessageActionHandlers({ onRetry });
    chatView.addUserMessage('rewrite this');
    const msg = chatView.createAssistantMessage();
    msg.markError('Model timed out');
    msg.finalizeForHistory();
    expect(msg.el.querySelector('[data-action="copy"]')).toBeNull();
    const retry = msg.el.querySelector('[data-action="retry"]');
    expect(retry.getAttribute('aria-label')).toBe('Retry request');
    retry.click();
    expect(onRetry).toHaveBeenCalledWith('rewrite this');
  });

  test('a cancelled answer offers Retry', () => {
    setupDom();
    chatView.setMessageActionHandlers({ onRetry: jest.fn() });
    chatView.addUserMessage('translate');
    const msg = chatView.createAssistantMessage();
    msg.setStatus('Cancelled.');
    msg.finalizeForHistory();
    expect(msg.el.querySelector('[data-action="retry"]')).not.toBeNull();
  });

  test('an error that arrives after finalize adds Retry', () => {
    setupDom();
    chatView.setMessageActionHandlers({ onRetry: jest.fn() });
    chatView.addUserMessage('go');
    const msg = chatView.createAssistantMessage();
    msg.setText('partial');
    msg.finalizeForHistory();
    expect(msg.el.querySelector('[data-action="retry"]')).toBeNull();
    msg.markError('write failed');
    expect(msg.el.querySelectorAll('.msg-actions')).toHaveLength(1);
    expect(msg.el.querySelector('[data-action="retry"]')).not.toBeNull();
  });

  test('requests with attachments cannot be retried verbatim', () => {
    setupDom();
    chatView.setMessageActionHandlers({ onRetry: jest.fn() });
    chatView.addUserMessage('read this', [{ name: 'a.pdf', kind: 'pdf', size: 3 }]);
    const msg = chatView.createAssistantMessage();
    msg.markError('failed');
    msg.finalizeForHistory();
    expect(msg.el.querySelector('[data-action="retry"]')).toBeNull();
  });

  test('system notes never offer Retry', () => {
    setupDom();
    chatView.setMessageActionHandlers({ onRetry: jest.fn() });
    chatView.addUserMessage('first');
    chatView.createAssistantMessage().finalizeForHistory();
    const note = chatView.addSystemNote('Heads up');
    note.markError('note failed');
    note.finalizeForHistory();
    expect(note.el.querySelector('[data-action="retry"]')).toBeNull();
  });

  test('restored failed answers offer Retry for their own request', () => {
    setupDom();
    const onRetry = jest.fn();
    chatView.setMessageActionHandlers({ onRetry });
    chatView.renderHistory([
      { id: 'm-0', role: 'user', text: 'first ask', ts: 'a' },
      { id: 'm-1', role: 'assistant', text: 'fine', status: '', error: null, ts: 'b' },
      { id: 'm-2', role: 'user', text: 'second ask', ts: 'c' },
      { id: 'm-3', role: 'assistant', text: '', status: '', error: 'boom', ts: 'd' },
    ]);
    const assistants = document.querySelectorAll('.chat-message-assistant');
    expect(assistants[0].querySelector('[data-action="retry"]')).toBeNull();
    expect(assistants[0].querySelector('[data-action="copy"]')).not.toBeNull();
    assistants[1].querySelector('[data-action="retry"]').click();
    expect(onRetry).toHaveBeenCalledWith('second ask');
  });
});

describe('live work timer', () => {
  test('the work log label counts elapsed seconds until it collapses', () => {
    jest.useFakeTimers();
    setupDom();
    const msg = chatView.createAssistantMessage();
    msg.appendLogLine('Reading the selection');
    const toggle = msg.el.querySelector('.msg-worklog-toggle');
    expect(toggle.textContent).toBe('▾ Working…');
    jest.advanceTimersByTime(3000);
    expect(toggle.textContent).toBe('▾ Working… 3s');
    msg.collapseLog();
    expect(toggle.textContent).toMatch(/^▸ Worked for \ds · 1 step$/);
    const collapsed = toggle.textContent;
    jest.advanceTimersByTime(5000);
    expect(toggle.textContent).toBe(collapsed);
  });
});
