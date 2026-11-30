/** @jest-environment jsdom */
const fs = require('fs');
const path = require('path');
jest.mock('../src/lib/llm-client.js', () => ({ testConnection: jest.fn() }));
const { testConnection } = require('../src/lib/llm-client.js');
const { initSettings, openSettings, closeSettings, testConnectionUI } = require('../src/taskpane/ui/settings-view.js');
const { appState, defaultConfig } = require('../src/taskpane/app-state.js');
const { setConnectionStatus } = require('../src/taskpane/ui/status-bar.js');

beforeEach(() => {
    const html = fs.readFileSync(path.join(__dirname, '../src/taskpane/taskpane.html'), 'utf8');
    document.body.innerHTML = html.slice(html.indexOf('<body>') + 6, html.indexOf('</body>'));
    appState.config = defaultConfig();
    global.fetch = jest.fn(async () => ({ ok: false }));
    testConnection.mockResolvedValue({ models: [{ id: 'alpha' }, { id: 'beta' }] });
    initSettings();
});
afterEach(() => { closeSettings(); });

test('the history budget input displays and persists the supported minimum', () => {
    const input = document.getElementById('contextBudgetInput');
    input.value = '12';
    input.dispatchEvent(new Event('change'));
    expect(input.value).toBe(input.min);
    expect(JSON.parse(localStorage.getItem('wordAI.config')).contextBudgetTokens).toBe(Number(input.min));
});

test('the Appearance theme select applies and persists the theme', () => {
    const select = document.getElementById('themeSelect');
    expect(select.closest('#settingsPageGeneral')).not.toBeNull();
    expect(select.value).toBe('auto');
    select.value = 'dark';
    select.dispatchEvent(new Event('change'));
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    expect(JSON.parse(localStorage.getItem('wordAI.config')).theme).toBe('dark');
    select.value = 'auto';
    select.dispatchEvent(new Event('change'));
    // jsdom has no Office theme or matchMedia: auto falls back to light.
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
});

test('the real taskpane markup wraps the message list with the jump-to-latest button', () => {
    const region = document.querySelector('.chat-scroll-region');
    expect(region.querySelector('#chatMessages')).not.toBeNull();
    const jump = region.querySelector('#jumpToLatestBtn');
    expect(jump.hidden).toBe(true);
    expect(jump.getAttribute('aria-label')).toBe('Jump to latest message');
});

test('real taskpane markup integrates IME send, DOM confirmation and Settings entry', async () => {
    const { initInputBar } = require('../src/taskpane/ui/input-bar.js');
    const onSubmit = jest.fn();
    initInputBar({
        onSubmit, onCancel: jest.fn(), getSkills: () => [], onOpenSettings: openSettings,
        getModelMenuState: () => ({ models: ['alpha', 'beta'], currentModel: 'alpha' }),
        getThinkingMenuState: () => ({
            options: [{ value: 'default', label: 'Default' }, { value: 'high', label: 'High' }],
            current: 'high',
        }),
        onPickModel: jest.fn(),
        onPickThinkingLevel: jest.fn(),
        getAutoApply: () => appState.config.autoApplyChanges,
        getTrackChanges: () => appState.config.trackChangesEnabled,
        setAutoApply: (enabled) => { appState.config.autoApplyChanges = enabled; },
    });
    const input = document.getElementById('chatInput');
    input.focus();
    input.value = 'Review this paragraph';
    input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true }));
    expect(onSubmit).not.toHaveBeenCalled();
    input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(onSubmit).toHaveBeenCalledWith('Review this paragraph', []);
    const toggle = document.getElementById('autoApplyToggle');
    toggle.focus();
    toggle.click();
    expect(document.activeElement.dataset.confirm).toBe('cancel');
    expect(appState.config.autoApplyChanges).toBe(false);
    document.querySelector('[data-confirm="enable"]').click();
    await Promise.resolve();
    expect(appState.config.autoApplyChanges).toBe(true);
    expect(document.activeElement).toBe(toggle);
    const model = document.getElementById('modelPill');
    model.focus();
    model.click();
    const menu = document.getElementById('modelMenu');
    expect(menu.hidden).toBe(false);
    expect(menu.querySelectorAll('[role="option"]').length).toBe(2);
    expect(menu.querySelector('.skill-picker-item.current')).not.toBeNull();
    // Escape closes the popover and restores focus to the pill.
    model.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(menu.hidden).toBe(true);
    expect(document.activeElement).toBe(model);
    // The thinking pill opens its own level picker; opening it closes the
    // model menu when both are wired.
    const thinking = document.getElementById('thinkingPill');
    model.click();
    thinking.click();
    const thinkingMenu = document.getElementById('thinkingMenu');
    expect(menu.hidden).toBe(true);
    expect(thinkingMenu.hidden).toBe(false);
    expect(thinkingMenu.querySelectorAll('[role="option"]')).toHaveLength(2);
    expect(thinkingMenu.querySelector('.skill-picker-item.current')).not.toBeNull();
    thinking.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(thinkingMenu.hidden).toBe(true);
    // Settings stays reachable from the model popover footer.
    model.focus();
    model.click();
    expect(menu.hidden).toBe(false);
    menu.querySelector('.model-menu-footer button').click();
    expect(document.activeElement.id).toBe('settingsCloseBtn');
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(document.getElementById('settingsOverlay').hidden).toBe(true);
    expect(document.activeElement).toBe(model);
});

test('settings enters, traps and restores focus; model keyboard selection updates ARIA', async () => {
    const opener = document.getElementById('settingsBtn');
    opener.focus();
    openSettings();
    expect(document.activeElement.id).toBe('settingsCloseBtn');
    opener.focus();
    expect(document.activeElement.id).toBe('settingsCloseBtn');
    await testConnectionUI();
    const input = document.getElementById('modelSelect');
    input.focus();
    input.value = 'bet';
    input.dispatchEvent(new Event('input'));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    const option = document.getElementById(input.getAttribute('aria-activedescendant'));
    expect(option.textContent).toBe('beta');
    expect(option.getAttribute('aria-selected')).toBe('true');
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(input.value).toBe('beta');
    expect(input.getAttribute('aria-expanded')).toBe('false');
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(document.getElementById('settingsOverlay').hidden).toBe(true);
    expect(document.activeElement).toBe(opener);
});

test('Settings tabs and nested prompt modal remain keyboard accessible', () => {
    openSettings();
    const general = document.getElementById('settingsTabGeneral');
    general.focus();
    general.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    expect(document.activeElement.id).toBe('settingsTabDocument');
    expect(document.getElementById('settingsPageDocument').hidden).toBe(false);
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    expect(document.activeElement.id).toBe('settingsTabEditing');
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    expect(document.activeElement.id).toBe('settingsTabImages');
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    expect(document.activeElement.id).toBe('settingsTabPrompts');
    expect(general.tabIndex).toBe(-1);
    const select = document.getElementById('promptSelect-amendment');
    select.value = '';
    document.getElementById('promptTextarea-amendment').value = 'Rewrite';
    const save = document.getElementById('savePromptBtn-amendment');
    save.focus();
    save.click();
    expect(document.activeElement.id).toBe('promptName');
    document.getElementById('promptName').dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true }));
    expect(document.activeElement.id).toBe('savePromptCancelBtn');
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(document.activeElement).toBe(save);
    expect(document.getElementById('settingsOverlay').hidden).toBe(false);
});

test('keyboard navigation can leave a collapsed Settings disclosure', () => {
    openSettings('general');
    const summary = document.querySelector('#chatConnectionDetails > summary');
    summary.focus();
    const tab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    expect(summary.dispatchEvent(tab)).toBe(true);
    expect(document.activeElement).toBe(summary);
});

test('connection errors are visible in the composer and settings, then clear on success', () => {
    setConnectionStatus('error', 'API key required');
    expect(document.getElementById('connectionError').hidden).toBe(false);
    expect(document.getElementById('settingsConnectionStatus').textContent).toBe('API key required');
    setConnectionStatus('connected', 'Connected');
    expect(document.getElementById('connectionError').hidden).toBe(true);
    expect(document.getElementById('settingsConnectionStatus').textContent).toBe('Connected');
});

test('turning Track Changes off disables automatic writes and explains why', () => {
    appState.config.autoApplyChanges = true;
    const tracking = document.getElementById('trackChangesCheckbox');
    tracking.checked = false;
    tracking.dispatchEvent(new Event('change'));
    expect(appState.config.autoApplyChanges).toBe(false);
    expect(document.getElementById('inputError').textContent).toContain('Track Changes is off');
});

test('Editing settings persists automatic undo cleanup and restores the saved checkbox', () => {
    const { loadSettings } = require('../src/taskpane/app-state.js');
    const { updateUIFromConfig } = require('../src/taskpane/ui/settings-view.js');
    openSettings('editing');
    const checkbox = document.getElementById('clearUndoHistoryAfterApplyCheckbox');
    expect(checkbox.checked).toBe(false);
    expect(document.getElementById(checkbox.getAttribute('aria-describedby')).textContent).toContain('earlier manual edits');
    checkbox.click();
    expect(appState.config.clearUndoHistoryAfterApply).toBe(true);
    expect(JSON.parse(localStorage.getItem('wordAI.config')).clearUndoHistoryAfterApply).toBe(true);
    appState.config = defaultConfig();
    loadSettings();
    updateUIFromConfig();
    expect(checkbox.checked).toBe(true);
    checkbox.click();
    expect(JSON.parse(localStorage.getItem('wordAI.config')).clearUndoHistoryAfterApply).toBe(false);
});

test('Editing settings wires the manual undo-history control and its confirmation', async () => {
    global.Office = { context: { requirements: { isSetSupported: () => true } } };
    global.Word = { run: jest.fn() };
    openSettings('editing');
    const button = document.getElementById('clearUndoHistoryBtn');
    button.focus();
    button.click();
    for (let i = 0; i < 8; i++) await Promise.resolve();
    expect(document.getElementById('settingsPageEditing').contains(button)).toBe(true);
    expect(document.activeElement.dataset.confirm).toBe('cancel');
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await Promise.resolve();
    expect(document.getElementById('settingsOverlay').hidden).toBe(false);
    expect(document.activeElement).toBe(button);
    expect(Word.run).not.toHaveBeenCalled();
    delete global.Word;
    delete global.Office;
});

test('closing Settings flushes a pending edit without rechecking an unchanged connection', async () => {
    await testConnectionUI();
    testConnection.mockClear();
    openSettings('general');
    const model = document.getElementById('modelSelect');
    model.value = 'new-model';
    model.dispatchEvent(new Event('input'));
    expect(document.getElementById('settingsSaveStatus').textContent).toBe('Saving…');
    document.getElementById('settingsCloseBtn').click();
    const saved = JSON.parse(localStorage.getItem('wordAI.config'));
    expect(saved.providers[saved.backend].model).toBe('new-model');
    expect(testConnection).not.toHaveBeenCalled();
});

test('authentication feedback distinguishes a missing key from a rejected key', async () => {
    testConnection.mockRejectedValue(new Error('HTTP 401'));
    const status = document.getElementById('settingsConnectionStatus');
    await testConnectionUI();
    expect(status.dataset.state).toBe('error');
    expect(status.textContent).toContain('Enter an API key');
    const key = document.getElementById('apiKey');
    key.value = 'test-key';
    key.dispatchEvent(new Event('input'));
    await testConnectionUI();
    expect(status.textContent).toContain('Check the API key and its permissions');
});
