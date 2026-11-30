/** @jest-environment jsdom */

/**
 * Composer persistence and keyboard control (ui/input-bar.js): the unsent
 * draft survives a reload per document, ↑/↓ recall survives a reload, and
 * Esc stops a running turn from the chat surface only.
 */

const { initInputBar } = require('../src/taskpane/ui/input-bar.js');

const DRAFT_KEY = 'claric.draft.test-doc';
const HISTORY_KEY = 'claric.inputHistory';

function setup(overrides = {}) {
  document.body.innerHTML = `
    <div class="app">
      <div class="chat-scroll-region"><main id="chatMessages"></main></div>
      <footer class="input-bar">
        <textarea id="chatInput"></textarea>
        <button id="sendBtn"></button>
        <div id="skillPicker" hidden></div>
        <div id="skillsMenu" hidden></div>
        <button id="addSkillBtn"></button>
        <div id="modelMenu" hidden></div>
        <div id="thinkingMenu" hidden></div>
      </footer>
      <aside id="logDrawer"><button id="drawerBtn">x</button></aside>
    </div>`;
  const deps = {
    onSubmit: jest.fn(), onCancel: jest.fn(), getSkills: () => [], onOpenSettings: jest.fn(),
    draftStorageKey: DRAFT_KEY, historyStorageKey: HISTORY_KEY, ...overrides,
  };
  const bar = initInputBar(deps);
  return { bar, deps, textarea: document.getElementById('chatInput') };
}

function type(textarea, value) {
  textarea.value = value;
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
}

function press(target, key, init = {}) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

beforeEach(() => {
  localStorage.clear();
  jest.useFakeTimers();
});

afterEach(() => {
  jest.useRealTimers();
});

describe('draft persistence', () => {
  test('typing saves the draft after a short pause and restores it on init', () => {
    const { textarea } = setup();
    type(textarea, 'Make the tone more formal');
    expect(localStorage.getItem(DRAFT_KEY)).toBeNull();
    jest.advanceTimersByTime(400);
    expect(localStorage.getItem(DRAFT_KEY)).toBe('Make the tone more formal');

    const reloaded = setup();
    expect(reloaded.textarea.value).toBe('Make the tone more formal');
  });

  test('clearing the composer (post-submit setValue) removes the saved draft', () => {
    const { bar, textarea } = setup();
    type(textarea, 'draft');
    jest.advanceTimersByTime(400);
    bar.setValue('');
    expect(localStorage.getItem(DRAFT_KEY)).toBeNull();
  });

  test('without a storage key nothing is written', () => {
    const { textarea } = setup({ draftStorageKey: undefined, historyStorageKey: undefined });
    type(textarea, 'ephemeral');
    jest.advanceTimersByTime(1000);
    press(textarea, 'Enter');
    expect(localStorage.length).toBe(0);
  });

  test('storage failures never break typing', () => {
    const setItem = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota'); });
    try {
      const { textarea, deps } = setup();
      type(textarea, 'still works');
      jest.advanceTimersByTime(400);
      press(textarea, 'Enter');
      expect(deps.onSubmit).toHaveBeenCalledWith('still works', []);
    } finally {
      setItem.mockRestore();
    }
  });
});

describe('prompt recall persistence', () => {
  test('submitted prompts are recalled with ↑ after a reload', () => {
    const first = setup();
    type(first.textarea, 'first prompt');
    press(first.textarea, 'Enter');
    type(first.textarea, 'second prompt');
    press(first.textarea, 'Enter');
    expect(JSON.parse(localStorage.getItem(HISTORY_KEY))).toEqual(['first prompt', 'second prompt']);

    const { textarea } = setup();
    textarea.value = '';
    press(textarea, 'ArrowUp');
    expect(textarea.value).toBe('second prompt');
    press(textarea, 'ArrowUp');
    expect(textarea.value).toBe('first prompt');
  });

  test('corrupt stored history is ignored and very long prompts are not stored', () => {
    localStorage.setItem(HISTORY_KEY, '{not json');
    const { textarea } = setup();
    press(textarea, 'ArrowUp');
    expect(textarea.value).toBe('');
    type(textarea, 'x'.repeat(5000));
    press(textarea, 'Enter');
    expect(JSON.parse(localStorage.getItem(HISTORY_KEY))).toEqual([]);
  });
});

describe('Esc stops a running turn', () => {
  test('Esc on the chat surface cancels while processing, not when idle', () => {
    const { bar, deps } = setup();
    press(document.body, 'Escape');
    expect(deps.onCancel).not.toHaveBeenCalled();

    bar.setProcessing(true);
    expect(document.getElementById('sendBtn').title).toBe('Stop (Esc)');
    const event = press(document.body, 'Escape');
    expect(deps.onCancel).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);

    bar.setProcessing(false);
    expect(document.getElementById('sendBtn').title).toBe('Send (Enter)');
  });

  test('Esc inside another panel or with a composer menu open does not cancel', () => {
    const { bar, deps } = setup();
    bar.setProcessing(true);
    const drawerBtn = document.getElementById('drawerBtn');
    drawerBtn.focus();
    press(drawerBtn, 'Escape');
    expect(deps.onCancel).not.toHaveBeenCalled();

    document.body.focus();
    document.getElementById('modelMenu').removeAttribute('hidden');
    press(document.body, 'Escape');
    expect(deps.onCancel).not.toHaveBeenCalled();
  });

  test('an Escape already handled elsewhere is left alone', () => {
    const { bar, deps } = setup();
    bar.setProcessing(true);
    const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    event.preventDefault();
    document.body.dispatchEvent(event);
    expect(deps.onCancel).not.toHaveBeenCalled();
  });
});

describe('focusEnd', () => {
  test('places the caret after the text', () => {
    const { bar, textarea } = setup();
    bar.setValue('edit me');
    bar.focusEnd();
    expect(document.activeElement).toBe(textarea);
    expect(textarea.selectionStart).toBe('edit me'.length);
  });
});
