/**
 * Input Bar Module
 *
 * Bottom chat input: auto-growing textarea, slash-command skill picker popup,
 * send button that morphs into Cancel while a turn is processing, the model
 * pill (popover with the provider's model list) and the thinking pill
 * (popover with the capability-aware thinking levels). Both fall back to
 * opening Settings when no popover state provider is wired.
 *
 * @module ui/input-bar
 */

import {
    ATTACHMENT_KIND,
    detectAttachmentKind,
    validateAttachment,
    parseAttachment,
    formatBytes,
} from '../../lib/file-attachments.js';
import { confirmAutoApply } from './dialog.js';
import { loadLazyModule } from '../../lib/lazy-module-loader.js';

/** Type icons for attachment chips (text glyphs, matching the composer style). */
const ATTACHMENT_ICONS = Object.freeze({
    [ATTACHMENT_KIND.TEXT]: '¶',
    [ATTACHMENT_KIND.DOCX]: 'W',
    [ATTACHMENT_KIND.PDF]: '§',
    [ATTACHMENT_KIND.IMAGE]: '▦',
});

/**
 * Initializes the input bar.
 *
 * @param {object} deps
 * @param {function(string, Array<object>)} deps.onSubmit - Called with the raw
 *   input text and the parsed attachments ({name, kind, size, text?, dataUrl?})
 * @param {function()} deps.onCancel - Called when the morphed Cancel button is clicked
 * @param {function(): Array<object>} deps.getSkills - Returns the current skill list
 * @param {function()} deps.onOpenSettings - Opens the settings slide-over
 * @param {function(): {models: string[], currentModel: string}} [deps.getModelMenuState] - Popover
 *   content for the model pill: the provider's cached model catalog and the
 *   configured model. When omitted the pill falls back to opening Settings.
 * @param {function(): {options: Array<{value: string, label: string, description?: string}>, current: string, hint?: string}} [deps.getThinkingMenuState] - Popover
 *   content for the thinking pill: the capability-aware thinking options,
 *   the resolved current level, and the profile hint.
 * @param {function(string)} [deps.onPickModel] - Model id picked in the popover
 * @param {function(string)} [deps.onPickThinkingLevel] - Thinking level value picked
 * @param {function(): boolean} [deps.getAutoApply] - Current auto-apply setting
 * @param {function(): boolean} [deps.getTrackChanges] - Current tracking setting
 * @param {function(boolean)} [deps.setAutoApply] - Persists an auto-apply change
 * @param {function(string, string)} [deps.onLog] - Activity-log sink for
 *   attachment validation/parse failures
 * @param {string} [deps.draftStorageKey] - localStorage key for the unsent
 *   draft (per document). The draft survives a taskpane reload; omitted, the
 *   draft is not persisted.
 * @param {string} [deps.historyStorageKey] - localStorage key for the ↑/↓
 *   prompt recall list; omitted, the list lives in memory only.
 * @returns {{ setProcessing: function(boolean), setValue: function(string), focus: function(), setSelectionPreview: function(object|string), clearAttachments: function(), addAttachment: function(object): boolean }}
 */
export function initInputBar({ onSubmit, onCancel, getSkills, onOpenSettings, getModelMenuState, getThinkingMenuState, onPickModel, onPickThinkingLevel, getAutoApply, getTrackChanges, setAutoApply, onLog, draftStorageKey, historyStorageKey }) {
    const textarea = document.getElementById('chatInput');
    const sendBtn = document.getElementById('sendBtn');
    const picker = document.getElementById('skillPicker');
    const modelPill = document.getElementById('modelPill');
    const modelMenu = document.getElementById('modelMenu');
    const thinkingPill = document.getElementById('thinkingPill');
    const thinkingMenu = document.getElementById('thinkingMenu');
    const addSkillBtn = document.getElementById('addSkillBtn');
    const skillsMenu = document.getElementById('skillsMenu');
    const autoApplyToggle = document.getElementById('autoApplyToggle');
    const attachBtn = document.getElementById('attachBtn');
    const attachInput = document.getElementById('attachmentInput');
    const chipsEl = document.getElementById('attachmentChips');
    const errorEl = document.getElementById('inputError');
    const app = textarea.closest('.app');
    let dragDepth = 0;

    function clearDropFeedback() {
        dragDepth = 0;
        app?.classList.remove('file-drag-over', 'file-drag-busy');
        window.removeEventListener('blur', clearDropFeedback);
    }

    function isFileDrag(event) {
        const transfer = event.dataTransfer;
        return !!transfer && (Array.from(transfer.types || []).includes('Files')
            || Array.from(transfer.items || []).some((item) => item.kind === 'file')
            || transfer.files?.length > 0);
    }

    function rejectFiles(message) {
        attachmentErrors.push(message);
        showError(attachmentErrors.join('\n'));
        if (typeof onLog === 'function') onLog(message, 'warning');
    }

    function attachmentsBusy() {
        return processing || parsing || saving > 0;
    }

    function rejectBusyFiles() {
        rejectFiles('Files were not attached. Wait for the current message or attachments to finish, then try again.');
    }

    if (app) {
        const showDropFeedback = (event) => {
            if (!isFileDrag(event)) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = attachmentsBusy() ? 'none' : 'copy';
            if (event.type === 'dragenter') dragDepth += 1;
            app.classList.add('file-drag-over');
            app.classList.toggle('file-drag-busy', attachmentsBusy());
            window.addEventListener('blur', clearDropFeedback);
        };
        app.addEventListener('dragenter', showDropFeedback, true);
        app.addEventListener('dragover', showDropFeedback, true);
        app.addEventListener('dragleave', (event) => {
            if (!isFileDrag(event) && !dragDepth) return;
            dragDepth = Math.max(0, dragDepth - 1);
            if (!dragDepth || (event.relatedTarget && !app.contains(event.relatedTarget))) clearDropFeedback();
        }, true);
        app.addEventListener('dragend', clearDropFeedback, true);
        app.addEventListener('blur', clearDropFeedback, true);
        app.addEventListener('drop', (event) => {
            clearDropFeedback();
            if (!isFileDrag(event)) return;
            event.preventDefault();
            app.classList.add('file-drop-error');
            if (attachmentsBusy()) {
                rejectBusyFiles();
                return;
            }
            const transfer = event.dataTransfer;
            const items = Array.from(transfer.items || []).filter((item) => item.kind === 'file');
            const files = [];
            if (items.length) {
                for (const [index, item] of items.entries()) {
                    try {
                        const entry = item.webkitGetAsEntry?.();
                        if (entry?.isDirectory) {
                            rejectFiles(`${entry.name || 'Folder'}: folders are not supported. Drop individual files instead.`);
                            continue;
                        }
                        const file = item.getAsFile?.() || transfer.files?.[index];
                        if (file) files.push(file);
                        else rejectFiles('A dropped item could not be read. Drop individual files instead of folders.');
                    } catch (_error) {
                        rejectFiles('A dropped item could not be read. Drop individual files instead of folders.');
                    }
                }
            } else {
                files.push(...Array.from(transfer.files || []));
                if (!files.length) rejectFiles('No readable files were dropped. Drop individual files instead of folders.');
            }
            addFiles(files);
        }, true);
    }

    function showError(message) {
        if (!errorEl) return;
        errorEl.textContent = String(message || 'Something went wrong.');
        errorEl.hidden = false;
    }

    function clearError() {
        app?.classList.remove('file-drop-error');
        if (!errorEl) return;
        errorEl.textContent = '';
        errorEl.hidden = true;
    }

    // Attachments pending submission ({name, kind, size, text?, dataUrl?,
    // pending?}). A picked file gets a `pending: true` placeholder chip
    // immediately; parsing swaps in the parsed object. Cleared on submit
    // and on new chat.
    let attachments = [];
    const rawFiles = new WeakMap();
    const savingFiles = new WeakSet();
    let saving = 0;

    let processing = false;
    let composing = false;
    let pickerItems = [];
    let pickerIndex = 0;

    // Submitted-prompt history for the ↑/↓ recall (terminal-style).
    // Duplicates collapse, the in-progress draft is preserved. Persisted
    // (bounded) when the bootstrap supplies a storage key.
    const MAX_INPUT_HISTORY = 100;
    const MAX_STORED_HISTORY = 50;
    const MAX_STORED_ENTRY_CHARS = 4000;
    const inputHistory = loadStoredHistory();
    let historyIndex = null;
    let historyDraft = '';
    let draftSaveTimer = null;

    function loadStoredHistory() {
        if (!historyStorageKey) return [];
        try {
            const parsed = JSON.parse(localStorage.getItem(historyStorageKey) || '[]');
            return Array.isArray(parsed)
                ? parsed.filter((entry) => typeof entry === 'string' && entry.trim()).slice(-MAX_INPUT_HISTORY)
                : [];
        } catch {
            return [];
        }
    }

    function persistHistory() {
        if (!historyStorageKey) return;
        try {
            const stored = inputHistory
                .filter((entry) => entry.length <= MAX_STORED_ENTRY_CHARS)
                .slice(-MAX_STORED_HISTORY);
            localStorage.setItem(historyStorageKey, JSON.stringify(stored));
        } catch { /* Storage full or unavailable: recall stays in memory. */ }
    }

    /** Writes the draft now (empty drafts remove the key). */
    function saveDraftNow() {
        clearTimeout(draftSaveTimer);
        draftSaveTimer = null;
        if (!draftStorageKey) return;
        try {
            const value = textarea.value;
            if (value.trim()) localStorage.setItem(draftStorageKey, value);
            else localStorage.removeItem(draftStorageKey);
        } catch { /* Best effort: an unsaved draft only matters on reload. */ }
    }

    function scheduleDraftSave() {
        if (!draftStorageKey) return;
        clearTimeout(draftSaveTimer);
        draftSaveTimer = setTimeout(saveDraftNow, 400);
    }

    /** Filters skills by the text after '/' and re-renders the picker. */
    function refreshPicker(filter) {
        const skills = (getSkills() || []).filter((s) =>
            s.slash.toLowerCase().includes(filter.toLowerCase()) ||
            s.name.toLowerCase().includes(filter.toLowerCase())
        );
        pickerItems = skills;
        pickerIndex = 0;
        picker.innerHTML = '';
        if (skills.length === 0) {
            picker.setAttribute('hidden', '');
            return;
        }
        skills.forEach((skill, i) => {
            const item = document.createElement('button');
            item.type = 'button';
            item.id = `skill-picker-option-${i}`;
            item.setAttribute('role', 'option');
            item.className = 'skill-picker-item' + (i === pickerIndex ? ' active' : '');

            const name = document.createElement('span');
            name.className = 'skill-picker-name';
            name.textContent = skill.slash;
            const desc = document.createElement('span');
            desc.className = 'skill-picker-desc';
            desc.textContent = skill.description;

            item.appendChild(name);
            item.appendChild(desc);
            item.addEventListener('click', () => pickSkill(skill));
            picker.appendChild(item);
        });
        picker.setAttribute('aria-activedescendant', `skill-picker-option-${pickerIndex}`);
        textarea.setAttribute('aria-controls', 'skillPicker');
        picker.removeAttribute('hidden');
    }

    /** Inserts the chosen skill's slash command into the textarea. */
    function pickSkill(skill) {
        textarea.value = `${skill.slash} `;
        closePicker();
        textarea.focus();
        autosize();
    }

    function closePicker() {
        picker.setAttribute('hidden', '');
        picker.removeAttribute('aria-activedescendant');
        textarea.removeAttribute('aria-controls');
        pickerItems = [];
    }

    /** Moves the picker highlight by delta and updates item classes. */
    function movePicker(delta) {
        if (pickerItems.length === 0) return;
        pickerIndex = (pickerIndex + delta + pickerItems.length) % pickerItems.length;
        picker.setAttribute('aria-activedescendant', `skill-picker-option-${pickerIndex}`);
        picker.querySelectorAll('.skill-picker-item').forEach((el, i) => {
            const active = i === pickerIndex;
            el.classList.toggle('active', active);
            // Keep the keyboard-highlighted item visible when the list
            // overflows the picker's max-height and scrolls.
            if (active && typeof el.scrollIntoView === 'function') {
                el.scrollIntoView({ block: 'nearest' });
            }
        });
    }

    /** Grows the textarea up to a cap. */
    function autosize() {
        textarea.style.height = 'auto';
        textarea.style.height = `${Math.min(textarea.scrollHeight, 140)}px`;
    }

    function recordHistory(text) {
        if (inputHistory[inputHistory.length - 1] !== text) {
            inputHistory.push(text);
            if (inputHistory.length > MAX_INPUT_HISTORY) inputHistory.shift();
            persistHistory();
        }
        historyIndex = null;
        historyDraft = '';
    }

    function submitCurrent() {
        const text = textarea.value;
        if (parsing || saving) {
            showError([...attachmentErrors, saving ? 'Attachments are still saving. Wait before sending.' : 'Attachments are still loading. Wait before sending.'].join('\n'));
            return;
        }
        if ((!text.trim() && attachments.length === 0) || processing) return;
        closePicker();
        recordHistory(text);
        const sent = attachments;
        attachments = [];
        renderChips();
        onSubmit(text, sent);
    }

    /** Re-renders the attachment chip list above the composer. */
    function renderChips() {
        if (!chipsEl) return;
        chipsEl.innerHTML = '';
        if (attachments.length === 0) {
            chipsEl.setAttribute('hidden', '');
            return;
        }
        attachments.forEach((att, index) => {
            const chip = document.createElement('span');
            chip.className = 'attachment-chip' + (att.pending ? ' attachment-chip-pending' : '');
            chip.title = att.pending
                ? `${att.name} (${formatBytes(att.size)}) — parsing…`
                : `${att.name} (${formatBytes(att.size)})`;

            if (att.pending) {
                const spinner = document.createElement('span');
                spinner.className = 'attachment-chip-spinner';
                spinner.setAttribute('aria-hidden', 'true');
                chip.appendChild(spinner);
            } else if (att.kind === ATTACHMENT_KIND.IMAGE && att.dataUrl) {
                const thumb = document.createElement('img');
                thumb.className = 'attachment-chip-thumb';
                thumb.src = att.dataUrl;
                thumb.alt = att.name;
                chip.appendChild(thumb);
            } else {
                const icon = document.createElement('span');
                icon.className = 'attachment-chip-icon';
                icon.setAttribute('aria-hidden', 'true');
                icon.textContent = ATTACHMENT_ICONS[att.kind] || '¶';
                chip.appendChild(icon);
            }

            const name = document.createElement('span');
            name.className = 'attachment-chip-name';
            name.textContent = att.name;
            chip.appendChild(name);

            if (att.pending) {
                const status = document.createElement('span');
                status.className = 'attachment-chip-status';
                status.textContent = 'Parsing…';
                chip.appendChild(status);
            }

            if (!att.pending && rawFiles.has(att)) {
                const save = document.createElement('button');
                save.type = 'button';
                save.className = 'attachment-chip-save';
                save.textContent = savingFiles.has(att) ? 'Saving…' : 'Save';
                save.title = 'Save to library';
                save.setAttribute('aria-label', `Save ${att.name} to library`);
                save.disabled = processing || parsing || saving > 0;
                save.addEventListener('click', () => saveToLibrary(att));
                chip.appendChild(save);
            } else if (att.fileId) {
                const saved = document.createElement('span');
                saved.className = 'attachment-chip-status';
                saved.textContent = 'Saved';
                chip.appendChild(saved);
            }

            const remove = document.createElement('button');
            remove.type = 'button';
            remove.className = 'attachment-chip-remove';
            remove.textContent = '×';
            remove.title = 'Remove attachment';
            remove.setAttribute('aria-label', `Remove ${att.name}`);
            remove.addEventListener('click', () => {
                attachments.splice(index, 1);
                renderChips();
            });
            chip.appendChild(remove);
            chipsEl.appendChild(chip);
        });
        chipsEl.removeAttribute('hidden');
    }

    let attachmentGeneration = 0;
    let parsing = false;
    let attachmentErrors = [];

    async function saveToLibrary(att) {
        if (processing || parsing || saving || !rawFiles.has(att)) return;
        const generation = attachmentGeneration;
        saving += 1;
        clearDropFeedback();
        savingFiles.add(att);
        renderChips();
        try {
            const { saveFile } = await loadLazyModule('file-store', () => import(/* webpackChunkName: "file-store" */ '../../lib/file-store.js'));
            const meta = await saveFile(rawFiles.get(att));
            if (generation !== attachmentGeneration) return;
            const index = attachments.indexOf(att);
            if (index !== -1) {
                attachments[index] = Object.freeze({ ...att, fileId: meta.fileId, versionId: meta.versionId, source: meta.source });
                rawFiles.delete(att);
            }
            if (meta.parseError) showError(`Saved to library: ${meta.parseError}`);
        } catch (err) {
            if (generation === attachmentGeneration) showError(err.message || 'Could not save file to library.');
        } finally {
            savingFiles.delete(att);
            if (generation === attachmentGeneration) {
                saving -= 1;
                renderChips();
            }
        }
    }

    function addAttachment(parsed) {
        if (processing || parsing || saving || attachments.some((att) => att.pending)) {
            showError('Wait for the current message or attachments to finish before attaching a library file.');
            return false;
        }
        const valid = parsed && typeof parsed.name === 'string' && parsed.name.trim()
            && Object.values(ATTACHMENT_KIND).includes(parsed.kind)
            && Number.isFinite(parsed.size) && parsed.size >= 0 && !parsed.pending
            && (parsed.kind === ATTACHMENT_KIND.IMAGE
                ? typeof parsed.dataUrl === 'string' && /^data:image\/(png|jpeg|gif|webp);base64,[a-zA-Z0-9+/]*={0,2}$/.test(parsed.dataUrl) && parsed.dataUrl.length <= 6 * 1024 * 1024
                : typeof parsed.text === 'string');
        const verdict = valid ? validateAttachment(parsed, attachments) : { ok: false, error: 'Invalid library attachment.' };
        if (!verdict.ok) {
            showError(verdict.error);
            return false;
        }
        const snapshot = { name: parsed.name, kind: parsed.kind, size: parsed.size };
        for (const key of ['text', 'dataUrl', 'fileId', 'versionId', 'source']) {
            if (typeof parsed[key] === 'string') snapshot[key] = parsed[key];
        }
        attachments.push(Object.freeze(snapshot));
        clearError();
        renderChips();
        return true;
    }

    /**
     * Validates each picked, dropped or pasted file and shows a pending chip immediately,
     * then parses files one by one: a parsed result swaps into its chip and a
     * failure removes the chip (errors remain visible until reset).
     */
    async function addFiles(fileList) {
        clearDropFeedback();
        if (attachmentsBusy()) {
            rejectBusyFiles();
            return;
        }
        const generation = attachmentGeneration;
        parsing = true;
        if (attachBtn) attachBtn.disabled = true;
        sendBtn.setAttribute('aria-busy', 'true');
        const queue = [];
        for (const file of Array.from(fileList || [])) {
            if (generation !== attachmentGeneration) return;
            const kind = detectAttachmentKind(file.name, file.type);
            const verdict = validateAttachment({ name: file.name, size: file.size, kind }, attachments);
            if (!verdict.ok) {
                attachmentErrors.push(verdict.error);
                showError(attachmentErrors.join('\n'));
                if (typeof onLog === 'function') onLog(verdict.error, 'warning');
                continue;
            }
            const placeholder = { name: file.name, kind, size: file.size, pending: true };
            attachments.push(placeholder);
            queue.push({ file, placeholder });
        }
        renderChips();
        for (const { file, placeholder } of queue) {
            if (generation !== attachmentGeneration) return;
            try {
                const parsed = await parseAttachment(file);
                if (generation !== attachmentGeneration) return;
                const index = attachments.indexOf(placeholder);
                if (index === -1) continue; // removed while pending — drop the result
                attachments[index] = parsed;
                rawFiles.set(parsed, file);
                renderChips();
            } catch (err) {
                if (generation !== attachmentGeneration) return;
                const index = attachments.indexOf(placeholder);
                if (index !== -1) attachments.splice(index, 1);
                attachmentErrors.push(err.message);
                showError(attachmentErrors.join('\n'));
                if (typeof onLog === 'function') onLog(err.message, 'error');
                renderChips();
            }
        }
        parsing = false;
        if (attachBtn) attachBtn.disabled = processing;
        sendBtn.removeAttribute('aria-busy');
        if (attachmentErrors.length) showError(attachmentErrors.join('\n'));
        else clearError();
        renderChips();
    }

    if (attachBtn && attachInput) {
        attachBtn.addEventListener('click', () => attachInput.click());
        attachInput.addEventListener('change', () => {
            addFiles(attachInput.files);
            attachInput.value = ''; // re-picking the same file must re-fire change
        });
    }

    textarea.addEventListener('paste', (event) => {
        const transfer = event.clipboardData;
        if (!transfer) return;
        const items = Array.from(transfer.items || []).filter((item) => item.kind === 'file');
        const clipboardFiles = Array.from(transfer.files || []);
        if (!items.length && !clipboardFiles.length) return;

        // Read the clipboard synchronously: WebViews may clear it after the
        // paste handler returns. File pastes must not also insert a filename
        // or HTML representation into the draft; ordinary text keeps its default.
        event.preventDefault();
        if (attachmentsBusy()) {
            rejectBusyFiles();
            return;
        }
        const files = [];
        if (items.length) {
            for (const [index, item] of items.entries()) {
                try {
                    const entry = item.webkitGetAsEntry?.();
                    if (entry?.isDirectory) {
                        rejectFiles(`${entry.name || 'Folder'}: folders are not supported. Paste individual files instead.`);
                        continue;
                    }
                    const file = item.getAsFile?.() || clipboardFiles[index];
                    if (file) files.push(file);
                    else rejectFiles('A pasted item could not be read. Try attaching the file with the attachment button.');
                } catch (_error) {
                    rejectFiles('A pasted item could not be read. Try attaching the file with the attachment button.');
                }
            }
        } else {
            files.push(...clipboardFiles);
        }
        // items and files usually describe the same payload. Consume one
        // representation so a screenshot or copied file is attached once.
        addFiles(files);
    });

    textarea.addEventListener('compositionstart', () => {
        composing = true;
        closePicker();
    });

    textarea.addEventListener('compositionend', () => {
        composing = false;
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });

    textarea.addEventListener('input', () => {
        autosize();
        scheduleDraftSave();
        historyIndex = null; // manual edit — ↑ restarts from the newest entry
        if (composing) return;
        const value = textarea.value;
        if (value.startsWith('/')) {
            const spaceIdx = value.indexOf(' ');
            const filter = spaceIdx === -1 ? value.slice(1) : value.slice(1, spaceIdx);
            refreshPicker(filter);
        } else {
            closePicker();
        }
    });

    textarea.addEventListener('keydown', (e) => {
        if (composing || e.isComposing || e.keyCode === 229) return;
        const pickerOpen = !picker.hasAttribute('hidden');
        if (pickerOpen) {
            if (e.key === 'ArrowDown') { e.preventDefault(); movePicker(1); return; }
            if (e.key === 'ArrowUp') { e.preventDefault(); movePicker(-1); return; }
            if (e.key === 'Tab' || (e.key === 'Enter' && pickerItems.length > 0)) {
                e.preventDefault();
                pickSkill(pickerItems[pickerIndex]);
                return;
            }
            if (e.key === 'Escape') { closePicker(); return; }
        }
        // ↑/↓ recall submitted prompts (only when the picker is closed and
        // the caret sits at the very start/end, so multi-line caret moves
        // keep working).
        const caretOnFirstLine = textarea.value.slice(0, textarea.selectionStart).indexOf('\n') === -1;
        const caretOnLastLine = textarea.value.slice(textarea.selectionEnd).indexOf('\n') === -1;
        if (e.key === 'ArrowUp' && inputHistory.length > 0 && caretOnFirstLine) {
            e.preventDefault();
            if (historyIndex === null) {
                historyDraft = textarea.value;
                historyIndex = inputHistory.length - 1;
            } else if (historyIndex > 0) {
                historyIndex -= 1;
            }
            textarea.value = inputHistory[historyIndex];
            textarea.setSelectionRange(0, 0);
            autosize();
            return;
        }
        if (e.key === 'ArrowDown' && historyIndex !== null && caretOnLastLine) {
            e.preventDefault();
            historyIndex += 1;
            if (historyIndex >= inputHistory.length) {
                historyIndex = null;
                textarea.value = historyDraft;
            } else {
                textarea.value = inputHistory[historyIndex];
                textarea.setSelectionRange(textarea.value.length, textarea.value.length);
            }
            autosize();
            return;
        }
        if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            submitCurrent();
        }
    });

    sendBtn.addEventListener('click', () => {
        if (processing) {
            onCancel();
        } else {
            submitCurrent();
        }
    });

    // Esc stops a running turn. Only from the chat surface itself: overlays,
    // dialogs and the log drawer hold focus and keep their own Escape, and an
    // open composer menu closes first.
    const composerMenus = [picker, skillsMenu, modelMenu, thinkingMenu].filter(Boolean);
    document.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape' || !processing || e.defaultPrevented) return;
        if (composerMenus.some((menu) => !menu.hasAttribute('hidden'))) return;
        const active = document.activeElement;
        const onChatSurface = !active || active === document.body || active === textarea || active === sendBtn
            || !!active.closest?.('#chatMessages, .input-bar, .chat-scroll-region');
        if (!onChatSurface) return;
        e.preventDefault();
        onCancel();
    });

    // Clicking anywhere else closes the picker.
    document.addEventListener('click', (e) => {
        if (!picker.hasAttribute('hidden') && !picker.contains(e.target) && e.target !== textarea) {
            closePicker();
        }
    });

    // "+" opens a menu of all skills (the "/" picker's click-first twin).
    // Picking one inserts its slash command so the user can add arguments.
    function openSkillsMenu() {
        const skills = getSkills() || [];
        skillsMenu.innerHTML = '';
        if (skills.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'skill-picker-desc';
            empty.textContent = 'No slash commands available.';
            skillsMenu.appendChild(empty);
        }
        for (const skill of skills) {
            const item = document.createElement('button');
            item.type = 'button';
            item.className = 'skill-picker-item';
            item.setAttribute('role', 'menuitem');

            const name = document.createElement('span');
            name.className = 'skill-picker-name';
            name.textContent = skill.slash;
            const desc = document.createElement('span');
            desc.className = 'skill-picker-desc';
            desc.textContent = skill.description;

            item.appendChild(name);
            item.appendChild(desc);
            item.addEventListener('click', () => {
                closeSkillsMenu();
                pickSkill(skill);
            });
            skillsMenu.appendChild(item);
        }
        skillsMenu.removeAttribute('hidden');
        addSkillBtn.setAttribute('aria-expanded', 'true');
    }

    function closeSkillsMenu() {
        skillsMenu.setAttribute('hidden', '');
        addSkillBtn.setAttribute('aria-expanded', 'false');
    }

    if (addSkillBtn && skillsMenu) {
        addSkillBtn.addEventListener('click', () => {
            if (skillsMenu.hasAttribute('hidden')) {
                closePicker();
                openSkillsMenu();
            } else {
                closeSkillsMenu();
            }
        });
        document.addEventListener('click', (e) => {
            if (!skillsMenu.hasAttribute('hidden') &&
                !skillsMenu.contains(e.target) && e.target !== addSkillBtn) {
                closeSkillsMenu();
            }
        });
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && !skillsMenu.hasAttribute('hidden')) {
                closeSkillsMenu();
            }
        });
    }

    if (autoApplyToggle) {
        if (typeof getAutoApply === 'function') {
            autoApplyToggle.checked = getAutoApply() === true;
        }
        let confirming = false;
        autoApplyToggle.addEventListener('change', async () => {
            if (confirming) return;
            if (autoApplyToggle.checked) {
                autoApplyToggle.checked = false;
                if (getTrackChanges?.() === false) {
                    showError('Auto-apply requires Track Changes. Enable Track Changes in Settings first.');
                    return;
                }
                confirming = true;
                let confirmed = false;
                try {
                    confirmed = await confirmAutoApply();
                } catch (_error) {
                    showError('Confirmation unavailable. Auto-apply remains disabled.');
                } finally {
                    confirming = false;
                }
                if (!confirmed) return;
                if (getTrackChanges?.() === false) {
                    showError('Auto-apply requires Track Changes. Enable Track Changes in Settings first.');
                    return;
                }
                autoApplyToggle.checked = true;
            }
            if (typeof setAutoApply === 'function') setAutoApply(autoApplyToggle.checked);
        });
    }

    // Model + thinking pills: each opens its own popover, built on every
    // open so provider/model switches are always reflected. Both commit for
    // the next turn; a pill without its state provider (or without markup in
    // reduced test fixtures) keeps the old Settings shortcut behavior.
    const pillMenuClosers = [];

    /**
     * Wires one pill + listbox pair: toggle on click, ArrowUp/Down +
     * Enter keyboard selection, Escape/outside-click closing, and mutual
     * exclusion with the other pill menus. `build` renders content via
     * ({addSection, addEmpty, addOption, addFooter}, state).
     */
    function wirePillMenu({ pill, menu, getState, build }) {
        if (!pill || !menu || typeof getState !== 'function') {
            if (pill) pill.addEventListener('click', () => onOpenSettings());
            return;
        }
        const state = { options: [], index: -1 };

        const close = () => {
            menu.setAttribute('hidden', '');
            state.options = [];
            state.index = -1;
            pill.removeAttribute('aria-activedescendant');
            pill.setAttribute('aria-expanded', 'false');
        };

        /** Highlights the keyboard-focused option and keeps it in view. */
        const highlight = () => {
            menu.querySelectorAll('[role="option"]').forEach((el, i) => {
                const active = i === state.index;
                el.classList.toggle('active', active);
                el.setAttribute('aria-selected', String(active));
            });
            const current = state.options[state.index];
            if (current) {
                pill.setAttribute('aria-activedescendant', current.el.id);
                if (typeof current.el.scrollIntoView === 'function') {
                    current.el.scrollIntoView({ block: 'nearest' });
                }
            }
        };

        const move = (delta) => {
            if (state.options.length === 0) return;
            state.index = (state.index + delta + state.options.length) % state.options.length;
            highlight();
        };

        const addSection = (label) => {
            const heading = document.createElement('div');
            heading.className = 'model-menu-section';
            heading.textContent = label;
            menu.appendChild(heading);
        };

        const addEmpty = (text) => {
            const empty = document.createElement('div');
            empty.className = 'model-menu-empty';
            empty.textContent = text;
            menu.appendChild(empty);
        };

        const addOption = ({ label, description, checked, onPick }) => {
            const item = document.createElement('button');
            item.type = 'button';
            item.id = `${menu.id}-option-${state.options.length}`;
            item.setAttribute('role', 'option');
            item.setAttribute('aria-selected', 'false');
            item.className = 'skill-picker-item' + (checked ? ' current' : '');
            if (description) item.title = description;

            const check = document.createElement('span');
            check.className = 'model-menu-check';
            check.setAttribute('aria-hidden', 'true');
            check.textContent = checked ? '✓' : '';
            const name = document.createElement('span');
            name.className = 'model-menu-label';
            name.textContent = label;
            item.appendChild(check);
            item.appendChild(name);
            // One pick path for click and keyboard (Enter) so the menu
            // always closes before the commit runs.
            const pick = () => {
                close();
                onPick();
            };
            item.addEventListener('click', pick);
            menu.appendChild(item);
            state.options.push({ el: item, pick });
        };

        const addFooter = () => {
            const footer = document.createElement('div');
            footer.className = 'model-menu-footer';
            const settingsItem = document.createElement('button');
            settingsItem.type = 'button';
            settingsItem.className = 'skill-picker-item';
            settingsItem.textContent = 'Open settings…';
            settingsItem.addEventListener('click', () => {
                close();
                onOpenSettings();
            });
            footer.appendChild(settingsItem);
            menu.appendChild(footer);
        };

        const open = () => {
            for (const closeOther of pillMenuClosers) closeOther();
            menu.innerHTML = '';
            state.options = [];
            state.index = -1;
            closePicker();
            closeSkillsMenu();
            build({ addSection, addEmpty, addOption, addFooter }, getState() || {});
            menu.removeAttribute('hidden');
            pill.setAttribute('aria-expanded', 'true');
        };

        pillMenuClosers.push(close);
        pill.addEventListener('click', () => {
            if (menu.hasAttribute('hidden')) open();
            else close();
        });
        pill.addEventListener('keydown', (e) => {
            if (e.isComposing || e.keyCode === 229) return;
            if (menu.hasAttribute('hidden')) return;
            // Enter on a focused button would click the pill (toggle-close);
            // it picks the highlighted option instead.
            if (e.key === 'Enter') {
                e.preventDefault();
                const current = state.options[state.index];
                if (current) current.pick();
                else close();
            } else if (e.key === 'ArrowDown') {
                e.preventDefault();
                move(1);
            } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                move(-1);
            }
        });
        document.addEventListener('click', (e) => {
            // Contains, not equality: clicks landing on a pill's inner spans
            // (e.g. the thinking level label) bubble here too, and counting
            // them as outside clicks would close the menu in the same event
            // that just opened it.
            if (!menu.hasAttribute('hidden') &&
                !menu.contains(e.target) && !pill.contains(e.target)) {
                close();
            }
        });
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && !menu.hasAttribute('hidden')) {
                close();
                pill.focus();
            }
        });
    }

    wirePillMenu({
        pill: modelPill,
        menu: modelMenu,
        getState: getModelMenuState,
        build: ({ addSection, addEmpty, addOption, addFooter }, state) => {
            addSection('Model');
            const models = state.models || [];
            if (models.length === 0) addEmpty('No models loaded — refresh the list in Settings.');
            for (const id of models) {
                addOption({
                    label: id,
                    description: id === state.currentModel ? 'Current model' : '',
                    checked: id === state.currentModel,
                    onPick: () => onPickModel?.(id),
                });
            }
            addFooter();
        },
    });

    wirePillMenu({
        pill: thinkingPill,
        menu: thinkingMenu,
        getState: getThinkingMenuState,
        build: ({ addSection, addEmpty, addOption }, state) => {
            addSection('Thinking');
            for (const option of state.options || []) {
                addOption({
                    label: option.label,
                    description: option.description || '',
                    checked: option.value === state.current,
                    onPick: () => onPickThinkingLevel?.(option.value),
                });
            }
            if (state.hint) addEmpty(state.hint);
        },
    });

    // Restore an unsent draft from before a taskpane reload.
    if (draftStorageKey && !textarea.value) {
        try {
            const saved = localStorage.getItem(draftStorageKey);
            if (saved) {
                textarea.value = saved;
                autosize();
            }
        } catch { /* Storage unavailable: start empty. */ }
    }

    return {
        addAttachment,
        /** Morphs the send button between Send and Cancel; toggles input disable. */
        setProcessing(isProcessing) {
            processing = isProcessing;
            if (processing) clearDropFeedback();
            sendBtn.classList.toggle('cancel-mode', isProcessing);
            sendBtn.textContent = isProcessing ? '■' : '↑';
            sendBtn.title = isProcessing ? 'Stop (Esc)' : 'Send (Enter)';
            sendBtn.setAttribute('aria-label', isProcessing ? 'Cancel' : 'Send');
            textarea.disabled = isProcessing;
            if (attachBtn) attachBtn.disabled = isProcessing || parsing;
            renderChips();
        },
        /** Sets the textarea content (skill chips, Edit, post-submit clear). */
        setValue(text) {
            textarea.value = text;
            autosize();
            closePicker();
            historyIndex = null;
            saveDraftNow();
        },
        /** Places the caret at the end of the draft and focuses it. */
        focusEnd() {
            textarea.focus();
            const end = textarea.value.length;
            try { textarea.setSelectionRange(end, end); } catch { /* Not focusable yet. */ }
        },
        /** Focuses the textarea. */
        focus() {
            textarea.focus();
        },
        /** Drops pending attachments (new chat / history switch). */
        clearAttachments() {
            clearDropFeedback();
            attachmentGeneration += 1;
            saving = 0;
            parsing = false;
            attachmentErrors = [];
            clearError();
            sendBtn.removeAttribute('aria-busy');
            if (attachBtn) attachBtn.disabled = processing;
            attachments = [];
            renderChips();
        },
        /**
         * Shows/hides the live selection preview above the input.
         * Accepts the watcher's content object ({ text, images,
         * totalImages, hasMultiCellTableRegion, tableRegion } — image
         * entries carry dataUrl thumbnails; tableRegion entries carry
         * corner coords R1C1..RnCn) or a plain string (text only).
         * Empty text + no images + no table flag hides it.
         */
        setSelectionPreview(content) {
            const preview = document.getElementById('selectionPreview');
            const previewText = document.getElementById('selectionPreviewText');
            const previewImages = document.getElementById('selectionPreviewImages');
            if (!preview || !previewText || !previewImages) return;
            const text = typeof content === 'string' ? content : (content && content.text) || '';
            const images = content && Array.isArray(content.images) ? content.images : [];
            const total = (content && Number.isInteger(content.totalImages) && content.totalImages > images.length)
                ? content.totalImages : images.length;
            const tableRegion = (content && typeof content.tableRegion === 'object') ? content.tableRegion : null;
            const hasTable = !!(content && content.hasMultiCellTableRegion);
            const trimmed = text.trim();
            if (!trimmed && images.length === 0 && !hasTable) {
                preview.setAttribute('hidden', '');
                return;
            }
            previewText.textContent = trimmed;
            previewText.title = trimmed;
            previewText.toggleAttribute('hidden', !trimmed);
            previewImages.innerHTML = '';
            // Table region badge renders first when present — multi-cell
            // regions route into the table tool session, not the text
            // pipeline, so the badge primes the user to expect ops output.
            if (hasTable) {
                const label = tableRegion
                    ? `Table R${tableRegion.startRow}C${tableRegion.startCol} → R${tableRegion.endRow}C${tableRegion.endCol}`
                    : 'Table region';
                const tag = document.createElement('span');
                tag.className = 'selection-preview-table';
                tag.textContent = label;
                tag.title = label;
                previewImages.appendChild(tag);
            }
            images.forEach((img) => {
                if (!img || !img.dataUrl) return;
                const el = document.createElement('img');
                el.className = 'selection-preview-img';
                el.src = img.dataUrl;
                el.alt = img.altText || 'Selected image';
                el.title = `${img.width || '?'}×${img.height || '?'}pt${img.altText ? ` — ${img.altText}` : ''}`;
                previewImages.appendChild(el);
            });
            if (total > images.length) {
                const more = document.createElement('span');
                more.className = 'selection-preview-more';
                more.textContent = `+${total - images.length}`;
                previewImages.appendChild(more);
            }
            previewImages.toggleAttribute('hidden', previewImages.childNodes.length === 0);
            preview.removeAttribute('hidden');
        },
    };
}
