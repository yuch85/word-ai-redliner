/**
 * Taskpane Bootstrap
 *
 * Entry point for the chat-driven taskpane. Responsibilities are limited to:
 * wiring the UI modules together, detecting Word API capabilities, and
 * kicking off the initial connection test. All logic lives in:
 *
 *   app-state.js     - config, PromptManager, processing flags
 *   skills.js        - skill registry (built-in + custom prompts)
 *   conversation.js  - turn routing and orchestration
 *   word-actions.js  - document/LLM pipelines
 *   ui/*             - chat view, input bar, welcome, settings, status bar
 *
 * Module-level code only imports modules and registers Office.onReady, so the
 * module stays importable under Jest (node/jsdom) without Word globals.
 */

// Import CSS for webpack to bundle
import './taskpane.css';

import { appState, loadSettings, getActiveBackendConfig, persistSettings } from './app-state.js';
import { listSkills } from './skills.js';
import { createConversation } from './conversation.js';
import { watchSelection, revealTextSnippet } from './word-actions.js';
import { reapOrphanChunkBookmarks } from '../lib/reassembler.js';
import * as chatView from './ui/chat-view.js';
import { renderWelcomeChips, selectWelcomeSkills } from './ui/welcome.js';
import { initInputBar } from './ui/input-bar.js';
import { initContextCopy } from './ui/context-copy.js';
import { initAboutView } from './ui/about-view.js';
import { initScreenSharingView } from './ui/screen-sharing-view.js';
import { createSettingsLoader } from './settings-loader.js';
import { initStatusBar, addLog, addLogWithRetry, updateCommentStatusBar, toggleLogDrawer, getActivityLogText } from './ui/status-bar.js';
import { initHistoryView, openHistory } from './ui/history-view.js';
import { listSessions, loadSession as loadStoredSession, saveSession, deleteSession, setSessionScope } from './sessions.js';
import { cachedModels } from '../lib/model-catalog.js';
import { getModelCapabilities, resolveThinkingLevel, getThinkingHint } from '../lib/model-capabilities.js';
import { getHostPlatform } from '../lib/platform.js';
import { resolveDocumentIdentity } from './document-identity.js';
import { extractDocumentStructured } from '../lib/comment-extractor.js';
import { sendMessages } from '../lib/llm-client.js';
import { loadLazyModule } from '../lib/lazy-module-loader.js';
import { getNativeTextDiagnostics } from '../lib/native-text-diagnostics.js';
import { applyTheme } from './ui/theme.js';

if (typeof Office !== 'undefined') {
    Office.onReady((info) => {
        if (info.host === Office.HostType.Word) {
            void initialize().catch((error) => console.error('Claric initialization failed', error));
        }
    });
}

/**
 * Wires the modules together and starts the app. Called from Office.onReady.
 */
async function initialize() {
    const localIdentity = await resolveDocumentIdentity();
    setSessionScope(localIdentity);
    // Load saved settings (localStorage key unchanged: wordAI.config)
    loadSettings(appState, addLog);
    applyTheme(appState.config.theme);
    appState.promptManager.loadState();
    appState.log = addLog;

    // Status bar (log drawer, comment pending bar)
    const exportConfig = () => ({ ...appState.config,
        pairingToken: document.getElementById('crossDocumentToken')?.value || '' });
    initStatusBar({ getConfig: exportConfig });

    // Chat view
    chatView.initChatView();

    // Citation pills rebuilt from a restored session carry no closures — give
    // them the same reveal action the live turn uses.
    chatView.setCitationSelectHandler((searchText) => {
        revealTextSnippet({ log: addLog }, searchText);
    });

    // History slide-over (sessions saved to localStorage; survives reloads).
    initHistoryView({
        onLoadSession: (session) => {
            newChat();
            chatView.setCurrentSession(session);
            input.focus();
        },
        onDeleteSession: (id) => {
            try { deleteSession(id); } catch (e) { addLog(`Delete session failed: ${e.message}`, 'error'); }
        },
        onNewChat: newChat,
    });

    /**
     * Persists the live session after a turn completes. Called by the
     * conversation orchestrator via createConversation's onTurnCommitted dep.
     * @param {object|null} session
     */
    function persistCurrentSession(session) {
        if (!session || !Array.isArray(session.messages) || session.messages.length === 0) return;
        try {
            saveSession(session.messages, { id: session.id, title: session.title });
        } catch (e) {
            addLog(`Save session failed: ${e.message}`, 'error');
        }
    }

    const { createDocumentWritingController } = await loadLazyModule('document-writing',
        () => import(/* webpackChunkName: "document-writing" */ './document-writing-controller.js'));
    const documentWriting = createDocumentWritingController({
        identity: localIdentity,
        readText: () => extractDocumentStructured({ richness: 'plain' }),
        getBackendConfig: getActiveBackendConfig,
        classify: (messages, signal, log, backend) => sendMessages(
            { ...backend, maxRetries: 0 }, messages, log, signal, 20000),
        log: addLog,
    });
    void loadLazyModule('document-type-view', () => import(/* webpackChunkName: "document-type-view" */ './ui/document-type-view.js'))
        .then(({ initDocumentTypeView }) => initDocumentTypeView(documentWriting))
        .catch((error) => addLog(`Could not load the document type controls: ${error.message}`, 'warning'));
    const settings = createSettingsLoader({ onConfigChanged: updateComposerPills, log: addLog, documentWriting });
    document.getElementById('settingsBtn').addEventListener('click', settings.open);
    initScreenSharingView({ log: addLog });

    // Input bar + conversation orchestration
    const input = initInputBar({
        draftStorageKey: `claric.draft.${encodeURIComponent(JSON.stringify([localIdentity.workspaceId, localIdentity.documentId]))}`,
        historyStorageKey: 'claric.inputHistory',
        onSubmit: (text, attachments) => conversation.submit(text, attachments),
        onCancel: () => conversation.cancel(),
        getSkills: () => listSkills(appState.promptManager),
        onOpenSettings: settings.open,
        getModelMenuState,
        getThinkingMenuState,
        onPickModel: (id) => settings.applyChatSelection({ model: id }),
        onPickThinkingLevel: (value) => settings.applyChatSelection({ thinkingLevel: value }),
        onLog: addLog,
        getAutoApply: () => appState.config.autoApplyChanges === true,
        getTrackChanges: () => appState.config.trackChangesEnabled,
        setAutoApply: (value) => {
            appState.config.autoApplyChanges = value === true;
            persistSettings(appState);
            addLog(value
                ? 'Auto-apply enabled. Proposed changes will write automatically; some structural changes may not be tracked.'
                : 'Auto-apply disabled — proposed changes will wait for your review.',
                'info');
        },
    });

    let files;
    const filesButton = document.getElementById('filesBtn');
    filesButton?.addEventListener('click', async () => {
        filesButton.disabled = true;
        filesButton.setAttribute('aria-busy', 'true');
        try {
            if (!files) {
                const { initFileLibraryView } = await loadLazyModule('file-library', () => import(/* webpackChunkName: "file-library" */ './ui/file-library-view.js'));
                files = initFileLibraryView({ onAttach: (attachment) => input.addAttachment(attachment) });
            }
            filesButton.disabled = false;
            filesButton.focus();
            await files.open();
        } catch (error) {
            addLog(`Could not open Files: ${error.message}`, 'error');
            chatView.addSystemNote(`Could not open Files: ${error.message}`);
        } finally {
            filesButton.disabled = false;
            filesButton.removeAttribute('aria-busy');
        }
    });

    const conversation = createConversation({
        appState,
        documentWriting,
        view: {
            addUserMessage: chatView.addUserMessage,
            createAssistantMessage: chatView.createAssistantMessage,
            addSystemNote: chatView.addSystemNote,
            hideWelcome: chatView.hideWelcome,
            renderWelcome: chatView.showWelcome,
            clearChat: chatView.clearChat,
            getCurrentSession: chatView.getCurrentSession,
        },
        input,
        log: addLog,
        logWithRetry: addLogWithRetry,
        getSessionLogging: (scope) => ({
            log: (message, type) => addLog(message, type, scope),
            logWithRetry: (message, type, retry) => addLogWithRetry(message, type, retry, scope),
        }),
        updateStatusBar: updateCommentStatusBar,
        onTurnCommitted: persistCurrentSession,
    });

    const resetContextCopy = initContextCopy({ getReport: async () => {
        const scope = conversation.getContextScope();
        const text = (id) => document.getElementById(id)?.textContent || '';
        const report = {
            state: { ...appState, config: exportConfig() },
            session: chatView.getCurrentSession(),
            chatText: Array.from(document.querySelectorAll('#chatMessages > .chat-message'), (el) => el.textContent).join('\n\n'),
            logs: getActivityLogText(scope),
            nativeDiagnostics: getNativeTextDiagnostics(scope),
            draft: document.getElementById('chatInput').value,
            attachments: text('attachmentChips'),
            metadata: {
                version: text('aboutVersion'), build: text('aboutBuild'), builtAt: text('aboutBuiltAt'),
                wordApi: text('aboutWordApi'), writingSettings: documentWriting.settings,
            },
        };
        const { buildContextReport } = await loadLazyModule('context-export', () => import(/* webpackChunkName: "context-export" */ './context-export.js'));
        return buildContextReport(report);
    } });

    function newChat() {
        conversation.newChat();
        resetContextCopy?.();
    }

    // Message actions: Edit puts a past request back into the composer;
    // Retry re-sends a failed or cancelled request as a new turn.
    chatView.setMessageActionHandlers({
        onEdit: (text) => {
            input.setValue(text);
            input.focusEnd();
        },
        onRetry: (text) => {
            if (appState.isProcessing || appState.isProcessingDoc) {
                addLog('Already processing. Stop the current run before retrying.', 'warning');
                return;
            }
            void conversation.submit(text, [], { keepComposer: true });
        },
    });

    // Proposal cards settle after their turn has already been finalized
    // (Apply/Reject clicks), so late state changes must re-persist the
    // session or history would keep them at "pending" forever.
    chatView.setProposalStateChangeHandler(() => {
        persistCurrentSession(chatView.getCurrentSession());
    });

    // Header buttons
    document.getElementById('historyBtn').addEventListener('click', openHistory);
    document.getElementById('logBtn').addEventListener('click', toggleLogDrawer);
    document.getElementById('newChatBtn').addEventListener('click', newChat);

    // Welcome skill chips fill the input with the slash command. The
    // built-ins only (hardcoded before) hid the reserved /mcp skill and
    // imported SKILL.md packages — show the full "get started" set.
    renderWelcomeChips(selectWelcomeSkills(listSkills(appState.promptManager)), (skill) => {
        input.setValue(`${skill.slash} `);
        input.focus();
    });

    updateComposerPills();
    const recent = listSessions();
    if (recent.length) {
        const restored = loadStoredSession(recent[0].id);
        if (restored) chatView.setCurrentSession(restored);
    }
    void loadLazyModule('cross-document-controller', () => import(/* webpackChunkName: "cross-document-controller" */ './cross-document-controller.js'))
        .then(({ initCrossDocumentConnection }) => initCrossDocumentConnection(localIdentity, { onOpenSettings: () => settings.open('workspace') }))
        .catch((error) => addLog(`Cross-document controls unavailable: ${error.message}`, 'warning'));

    // Live selection preview above the input bar (text snippet + image
    // thumbnails; image-bearing selections enter the turn's context via the
    // image tool session at submit time)
    watchSelection((content) => input.setSelectionPreview(content));

    // Startup hygiene: chunk bookmarks from a run interrupted by a reload
    // (or a crash) are unreferenced — no in-memory apply/discard closure
    // survives — so reap them before any new run creates its own. Best
    // effort; never blocks startup.
    reapOrphanChunkBookmarks(addLog);

    // Detect and log supported Word API version (diagnostics only)
    const apiVersions = ['1.8', '1.7', '1.6', '1.5', '1.4', '1.3', '1.2', '1.1'];
    let detectedVersion = 'unknown';
    try {
        if (typeof Office !== 'undefined' && Office.context && Office.context.requirements) {
            for (const ver of apiVersions) {
                if (Office.context.requirements.isSetSupported('WordApi', ver)) {
                    detectedVersion = ver;
                    break;
                }
            }
        }
    } catch { /* detection failed */ }
    addLog(`Word API version: ${detectedVersion}`, 'info');

    // Detect WordApi 1.4 support for comment features (graceful degradation:
    // comment-category turns report the requirement instead of failing).
    if (typeof Office !== 'undefined' && Office.context && Office.context.requirements) {
        appState.supportsComments = Office.context.requirements.isSetSupported('WordApi', '1.4');
        // Tracked changes and chunk bookmarks are WordApi 1.4 too; without
        // them every write pipeline is refused before the model runs.
        appState.supportsTrackedChanges = appState.supportsComments;
        // WordApi 1.3 covers table creation (Body/Range.insertTable, table
        // style/headerRowCount); table turns degrade gracefully without it.
        appState.supportsTables = Office.context.requirements.isSetSupported('WordApi', '1.3');
        addLog(`Page layout API (WordApiDesktop 1.3): ${Office.context.requirements.isSetSupported('WordApiDesktop', '1.3') ? 'available' : 'unavailable'}`, 'info');
    }
    if (!appState.supportsComments) {
        addLog('Comment features unavailable (requires Word API 1.4)', 'info');
    }
    if (!appState.supportsTrackedChanges) {
        addLog('Document editing unavailable (requires Word API 1.4); questions and summaries still work', 'warning');
    }
    if (!appState.supportsTables) {
        addLog('Table creation unavailable (requires Word API 1.3)', 'info');
    }

    // Detect the host platform (PC/Mac/OfficeOnline/...) — table row-level
    // revisions are only recorded by Word desktop, so table edits branch on it.
    appState.platform = getHostPlatform();
    addLog(`Host platform: ${appState.platform}`, 'info');

    // Auto-test connection and load models after the settings chunk is ready.
    void settings.testConnection();

    initAboutView({ platform: appState.platform, wordApiVersion: detectedVersion, log: addLog });

    addLog('Claric initialized.', 'info');
    input.focus();
}

/**
 * Updates the composer pills from the active provider config: the model pill
 * (provider/profile + model) and the thinking pill (resolved level label).
 * Wired as the settings onConfigChanged callback so every config change
 * refreshes both.
 */
function updateComposerPills() {
    const backendConfig = getActiveBackendConfig(appState);
    const pill = document.getElementById('modelPill');
    if (pill) {
        pill.textContent = backendConfig.model || '(no model)';
        pill.title = 'Switch model';
    }
    updateThinkingPill();
}

/** Trims the parenthetical note from a level label ("Default (High)" → "Default"). */
function trimLevelNote(label) {
    return String(label || '').replace(/\s*\([^)]*\)\s*$/, '').trim();
}

/** Updates the thinking pill label from the active model's capability profile. */
function updateThinkingPill() {
    const pill = document.getElementById('thinkingPill');
    if (!pill) return;
    const entry = appState.config.providers[appState.config.backend];
    const capabilities = getModelCapabilities(appState.config.backend, entry.model || '');
    const level = resolveThinkingLevel(capabilities, entry.thinkingLevel);
    const option = capabilities.options.find((candidate) => candidate.value === level);
    const label = option ? option.label : level;
    const labelEl = document.getElementById('thinkingPillLabel');
    if (labelEl) labelEl.textContent = trimLevelNote(label) || level;
    pill.title = `Thinking level: ${label}`;
}

/**
 * Builds the model pill popover content for the active provider: its cached
 * model catalog (empty until the connection probe filled it).
 */
function getModelMenuState() {
    const config = appState.config;
    const entry = config.providers[config.backend];
    return {
        models: cachedModels('chat', config.backend, entry),
        currentModel: entry.model || '',
    };
}

/**
 * Builds the thinking pill popover content: the configured model's
 * capability-aware level options and the resolved current level.
 */
function getThinkingMenuState() {
    const config = appState.config;
    const entry = config.providers[config.backend];
    const capabilities = getModelCapabilities(config.backend, entry.model || '');
    return {
        options: capabilities.options,
        current: resolveThinkingLevel(capabilities, entry.thinkingLevel),
        hint: getThinkingHint(capabilities),
    };
}
