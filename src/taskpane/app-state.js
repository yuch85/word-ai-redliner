/**
 * App State Module
 *
 * Central mutable state for the chat-driven taskpane: LLM configuration,
 * the shared PromptManager instance, processing flags, and the comment queue.
 * Extracted from the monolithic taskpane.js so every module reads/writes one
 * well-defined state object instead of module-level closures.
 *
 * Module-level code is side-effect free (safe to import under Jest/node).
 *
 * @module app-state
 */

import { PromptManager } from '../lib/prompt-manager.js';
import { CommentQueue } from '../lib/comment-queue.js';
import { DEFAULT_HISTORY_BUDGET_TOKENS, normalizeContextBudget } from '../lib/conversation-history.js';
import { KNOWN_PROVIDERS, defaultProviderConfig } from '../lib/providers.js';
import {
    KNOWN_IMAGE_PROVIDERS, defaultImageProviderConfig, imageSizesFor, DEFAULT_IMAGE_SIZE,
} from '../lib/image-providers.js';
import { THINKING_LEVEL_VALUES, normalizeMaxOutputTokens } from '../lib/model-capabilities.js';
import { TOOL_LOOP_LIMITS } from '../lib/tool-registry.js';
import { providerRequestConfig, normalizeProviderProfiles } from '../lib/provider-profiles.js';
import { THEME_PREFERENCES } from './ui/theme.js';

const KNOWN_RICHNESS = ['plain', 'headings', 'structured'];
const KNOWN_THINKING_LEVELS = THINKING_LEVEL_VALUES;
const DEFAULT_TEMPERATURE = 1;

/**
 * Builds the default configuration object.
 * Defaults come from provider presets, overridable via Settings/localStorage.
 *
 * @returns {object} A fresh default config
 */
export function defaultConfig() {
    return {
        backend: 'ollama',
        trackChangesEnabled: true,
        lineDiffEnabled: false,
        clearUndoHistoryAfterApply: false,
        docExtraction: {
            richness: 'structured'
        },
        trackedChangesExtraction: false,
        commentGranularity: 0,
        includeCommentsInSelection: false,
        mcpServers: [],
        mcpStepBudget: TOOL_LOOP_LIMITS.MAX_STEPS_DEFAULT,
        // Chat-history allowance per request, in estimated tokens (CJK-aware).
        // conversation-history.js holds a reserve back for the current
        // request + output; raise it for 200K–1M-context models.
        contextBudgetTokens: DEFAULT_HISTORY_BUDGET_TOKENS,
        autoApplyChanges: false,
        // Settings → Appearance: 'auto' follows the Office theme (or the OS
        // color scheme when Office reports none); see ui/theme.js.
        theme: 'auto',
        providers: defaultProviderConfig(),
        // Text-to-image generation for illustration turns. Disabled by default:
        // every preset needs a cloud API key, and an install that never
        // configures one keeps the existing SVG behavior untouched.
        imageGeneration: {
            enabled: false,
            provider: 'openai',
            providers: defaultImageProviderConfig(),
        }
    };
}

/**
 * The single shared application state. Mutated in place by UI handlers and
 * conversation orchestration; never re-assigned.
 */
export const appState = {
    config: defaultConfig(),
    promptManager: new PromptManager(),
    isProcessing: false,        // selection-scope op or chat Q&A in flight
    isProcessingDoc: false,     // document-scope chunked run in flight
    isProcessingSummary: false, // summary generation in flight
    processDocController: null, // AbortController for document-scope runs
    chatController: null,       // AbortController for chat Q&A streaming
    supportsComments: false,    // set during initialize() via WordApi 1.4 check
    // Tracked changes + bookmarks (WordApi 1.4) back every document write.
    // Unknown hosts stay true; the write paths still refuse unsupported hosts.
    supportsTrackedChanges: true,
    supportsTables: false,      // set during initialize() via WordApi 1.3 check
    platform: 'unknown',        // set during initialize() via Office.context.platform
    // Logging indirection so the CommentQueue can be constructed before the
    // DOM-backed addLog exists; initialize() replaces appState.log.
    log: (message, type = 'info') => console.log(`[${type.toUpperCase()}] ${message}`),
    commentQueue: null,
};
appState.commentQueue = new CommentQueue((message, type) => appState.log(message, type));

/**
 * Returns a request-ready copy of the currently selected provider config.
 * `provider` is derived at read time so model capability detection has the
 * backend id without adding non-user data to the persisted provider entry.
 *
 * @param {object} [state] - App state (defaults to the shared appState)
 * @returns {{ provider: string, url: string, apiKey: string, model: string, apiPath: string, thinkingLevel: string, temperature: number, maxTokens?: number }}
 */
export function getActiveBackendConfig(state = appState) {
    const provider = state.config.backend;
    return { ...providerRequestConfig(state.config.providers[provider]), provider };
}

/**
 * Returns a request-ready copy of the selected IMAGE provider config, or null
 * when image generation is off or the selected entry is unusable.
 *
 * Returning null (rather than a half-filled object) is what lets the
 * illustration route fall back to the SVG engine without every caller
 * re-checking `enabled`, endpoint, and model separately.
 *
 * @param {object} [state] - App state (defaults to the shared appState)
 * @returns {{ provider: string, url: string, apiKey: string, model: string,
 *   apiPath: string, size: string }|null}
 */
export function getActiveImageConfig(state = appState) {
    const image = state.config.imageGeneration;
    if (!image || !image.enabled) return null;
    const entry = image.providers && image.providers[image.provider];
    if (!entry || !entry.url || !entry.model) return null;
    return { ...providerRequestConfig(entry), provider: image.provider };
}

/**
 * True when an image model is configured well enough to attempt a generation.
 * The illustration route uses this to decide between the raster and SVG
 * engines (see illustrationRenderer).
 *
 * @param {object} [state] - App state (defaults to the shared appState)
 * @returns {boolean}
 */
export function isImageModelReady(state = appState) {
    return getActiveImageConfig(state) !== null;
}

/**
 * Validates one per-provider entry against its preset defaults.
 *
 * @param {object} defaults - The built-in default entry for this provider
 * @param {object} saved - The persisted entry (possibly partial/corrupt)
 * @returns {{url: string, apiKey: string, model: string, apiPath: string, thinkingLevel: string, temperature: number, maxTokens?: number}}
 */
function normalizeProviderEntry(defaults, saved) {
    return {
        url: typeof saved.url === 'string' && saved.url ? saved.url : defaults.url,
        apiKey: typeof saved.apiKey === 'string' ? saved.apiKey : '',
        model: typeof saved.model === 'string' && saved.model ? saved.model : defaults.model,
        apiPath: typeof saved.apiPath === 'string' && saved.apiPath ? saved.apiPath : defaults.apiPath,
        thinkingLevel: typeof saved.thinkingLevel === 'string' && KNOWN_THINKING_LEVELS.includes(saved.thinkingLevel)
            ? saved.thinkingLevel
            : (KNOWN_THINKING_LEVELS.includes(defaults.thinkingLevel) ? defaults.thinkingLevel : 'default'),
        temperature: Number.isFinite(saved.temperature) && saved.temperature >= 0 && saved.temperature <= 2
            ? saved.temperature
            : (Number.isFinite(defaults.temperature) && defaults.temperature >= 0 && defaults.temperature <= 2
                ? defaults.temperature
                : DEFAULT_TEMPERATURE),
        // Optional `max_tokens` override. Absent means the model's built-in
        // output budget or the provider default applies.
        maxTokens: normalizeMaxOutputTokens(saved.maxTokens) ?? normalizeMaxOutputTokens(defaults.maxTokens),
    };
}

/**
 * Merges a persisted config object onto the defaults, field by field.
 *
 * A shallow spread ({ ...config, ...parsed }) lets a corrupt or hand-edited
 * localStorage entry drop whole sections (e.g. replace `providers` with a
 * partial object), which later crashes on config.providers[backend].url.
 * Every field is validated here so loadSettings can never produce a config
 * that getActiveBackendConfig() cannot serve.
 *
 * Supports the pre-0.4.0 `backends` shape (Ollama/vLLM only) by migrating
 * it into the `providers` map.
 *
 * @param {object} defaults - The built-in defaults
 * @param {object} parsed - Whatever JSON.parse returned from localStorage
 * @returns {object} A fully-populated config
 */
export function normalizeConfig(defaults, parsedInput) {
    const parsed = parsedInput && typeof parsedInput === 'object' ? parsedInput : {};
    // Copy the providers map too: a bare spread aliases it, so the
    // per-provider writes below would mutate the caller's defaults object and
    // leak one call's saved providers into the next call's fallbacks.
    const out = { ...defaults, providers: { ...(defaults && defaults.providers) } };

    if (typeof parsed.backend === 'string' && KNOWN_PROVIDERS.includes(parsed.backend)) {
        out.backend = parsed.backend;
    }

    // New shape: providers map, merged entry-by-entry over the presets so
    // unknown/partial provider entries never break getActiveBackendConfig().
    if (parsed.providers && typeof parsed.providers === 'object') {
        for (const name of KNOWN_PROVIDERS) {
            const savedProvider = parsed.providers[name];
            if (savedProvider && typeof savedProvider === 'object') {
                out.providers[name] = normalizeProviderProfiles(savedProvider,
                    normalizeProviderEntry(defaults.providers[name], savedProvider),
                    (entry) => normalizeProviderEntry(defaults.providers[name], entry));
            }
        }
    } else if (parsed.backends && typeof parsed.backends === 'object') {
        // Legacy shape (v0.3.x): backends map with ollama/vllm entries.
        for (const name of KNOWN_PROVIDERS) {
            const savedBackend = parsed.backends[name];
            if (savedBackend && typeof savedBackend === 'object') {
                out.providers[name] = normalizeProviderEntry(defaults.providers[name], savedBackend);
            }
        }
    }

    if (typeof parsed.trackChangesEnabled === 'boolean') {
        out.trackChangesEnabled = parsed.trackChangesEnabled;
    }
    if (typeof parsed.lineDiffEnabled === 'boolean') {
        out.lineDiffEnabled = parsed.lineDiffEnabled;
    }
    if (typeof parsed.clearUndoHistoryAfterApply === 'boolean') {
        out.clearUndoHistoryAfterApply = parsed.clearUndoHistoryAfterApply;
    }

    if (parsed.docExtraction && typeof parsed.docExtraction === 'object') {
        const richness = parsed.docExtraction.richness;
        out.docExtraction = {
            richness: typeof richness === 'string' && KNOWN_RICHNESS.includes(richness) ? richness : 'structured',
        };
    }

    if (typeof parsed.trackedChangesExtraction === 'boolean') {
        out.trackedChangesExtraction = parsed.trackedChangesExtraction;
    }
    if (Number.isFinite(parsed.commentGranularity)) {
        out.commentGranularity = parsed.commentGranularity;
    }
    if (typeof parsed.includeCommentsInSelection === 'boolean') {
        out.includeCommentsInSelection = parsed.includeCommentsInSelection;
    }

    // MCP tool servers (lib/mcp-client.js): sanitize field-by-field so a
    // corrupt entry can never break the add-in.
    if (Array.isArray(parsed.mcpServers)) {
        out.mcpServers = parsed.mcpServers
            .filter((s) => s && typeof s === 'object')
            .map((s) => ({
                name: typeof s.name === 'string' ? s.name : '',
                url: typeof s.url === 'string' ? s.url : '',
                token: typeof s.token === 'string' ? s.token : '',
                enabled: s.enabled !== false,
            }))
            .slice(0, 10);
    }
    if (Number.isFinite(parsed.mcpStepBudget) && parsed.mcpStepBudget > 0) {
        out.mcpStepBudget = Math.min(Math.round(parsed.mcpStepBudget), 48);
    }
    if (Number.isFinite(parsed.contextBudgetTokens) && parsed.contextBudgetTokens > 0) {
        out.contextBudgetTokens = normalizeContextBudget(parsed.contextBudgetTokens);
    }
    if (typeof parsed.autoApplyChanges === 'boolean') {
        out.autoApplyChanges = parsed.autoApplyChanges;
    }
    if (typeof parsed.theme === 'string' && THEME_PREFERENCES.includes(parsed.theme)) {
        out.theme = parsed.theme;
    }

    // Image generation: validated field-by-field like `providers` above, and
    // for the same reason — a hand-edited or half-written localStorage entry
    // must never leave getActiveImageConfig() without a url/model to read.
    //
    // Only rebuilt when the defaults actually carry the section: this function
    // merges ONTO defaults and must not invent config the caller did not ask
    // for (callers pass partial defaults, and a fabricated section would then
    // appear in a config that never had one).
    if (defaults.imageGeneration) {
        out.imageGeneration = {
            ...defaults.imageGeneration,
            providers: { ...defaults.imageGeneration.providers },
        };
    }
    const savedImage = parsed.imageGeneration;
    if (out.imageGeneration && savedImage && typeof savedImage === 'object') {
        if (typeof savedImage.enabled === 'boolean') {
            out.imageGeneration.enabled = savedImage.enabled;
        }
        if (typeof savedImage.provider === 'string' && KNOWN_IMAGE_PROVIDERS.includes(savedImage.provider)) {
            out.imageGeneration.provider = savedImage.provider;
        }
        if (savedImage.providers && typeof savedImage.providers === 'object') {
            for (const name of KNOWN_IMAGE_PROVIDERS) {
                const saved = savedImage.providers[name];
                if (saved && typeof saved === 'object') {
                    out.imageGeneration.providers[name] = normalizeProviderProfiles(saved,
                        normalizeImageProviderEntry(defaults.imageGeneration.providers[name], saved, name),
                        (entry) => normalizeImageProviderEntry(defaults.imageGeneration.providers[name], entry, name));
                }
            }
        }
    }

    return out;
}

/**
 * Validates one image-provider entry against its preset defaults.
 *
 * @param {object} defaults - Built-in default entry for this provider
 * @param {object} saved - Persisted entry (possibly partial/corrupt)
 * @param {string} providerId - Provider id (selects the valid size list)
 * @returns {{url: string, apiKey: string, model: string, apiPath: string, size: string}}
 */
function normalizeImageProviderEntry(defaults, saved, providerId) {
    const validSizes = imageSizesFor(providerId);
    const hasOwn = (key) => Object.prototype.hasOwnProperty.call(saved, key);
    return {
        // An explicit empty URL/model is meaningful: it is how a user clears
        // stale credentials or a custom relay before entering a replacement.
        // Only a missing or non-string field falls back to the preset.
        url: hasOwn('url') && typeof saved.url === 'string' ? saved.url : defaults.url,
        apiKey: typeof saved.apiKey === 'string' ? saved.apiKey : '',
        model: hasOwn('model') && typeof saved.model === 'string' ? saved.model : defaults.model,
        apiPath: hasOwn('apiPath') && typeof saved.apiPath === 'string' ? saved.apiPath : defaults.apiPath,
        size: typeof saved.size === 'string' && validSizes.includes(saved.size)
            ? saved.size
            : (validSizes.includes(defaults.size) ? defaults.size : DEFAULT_IMAGE_SIZE),
    };
}

/**
 * Loads settings from localStorage ('wordAI.config') into state.config,
 * migrating legacy formats. Keeps defaults and logs a warning on corrupt data.
 *
 * @param {object} [state] - App state (defaults to the shared appState)
 * @param {function} [log] - Logging callback (message, type)
 */
export function loadSettings(state = appState, log = console.warn) {
    try {
        const saved = localStorage.getItem('wordAI.config');
        if (!saved) return;

        const parsed = JSON.parse(saved);

        if (parsed.ollamaUrl && !parsed.backends) {
            // Old flat format detected -- migrate to nested backends structure
            state.config = normalizeConfig(state.config, {
                backend: 'ollama',
                backends: {
                    ollama: {
                        url: parsed.ollamaUrl,
                        apiKey: parsed.apiKey || '',
                        model: parsed.selectedModel,
                    },
                },
                trackChangesEnabled: parsed.trackChangesEnabled,
                lineDiffEnabled: parsed.lineDiffEnabled,
            });
            // Save migrated config immediately so migration only runs once
            localStorage.setItem('wordAI.config', JSON.stringify(state.config));
        } else {
            // Nested format -- validate field by field against defaults
            state.config = normalizeConfig(state.config, parsed);
        }
    } catch (e) {
        // Corrupt JSON in localStorage -- keep defaults and tell the user
        // instead of silently discarding their saved settings.
        console.error("Failed to load settings:", e);
        log("Saved settings could not be read (corrupt data). Defaults restored.", "warning");
    }
}

/**
 * Persists state.config to localStorage ('wordAI.config').
 *
 * @param {object} [state] - App state (defaults to the shared appState)
 * @throws {Error} If localStorage write fails
 */
export function persistSettings(state = appState) {
    localStorage.setItem('wordAI.config', JSON.stringify(state.config));
}
