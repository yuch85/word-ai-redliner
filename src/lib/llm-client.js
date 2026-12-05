/**
 * Unified LLM Client Module
 *
 * Provides a shared abstraction over the configured LLM backend. Most
 * providers speak the OpenAI-compatible /v1/chat/completions format; the
 * Claude (Anthropic) preset uses the native /v1/messages API, dispatched
 * internally per request. Chat requests use the client clock and regional
 * settings to give the model a reference for time-sensitive tasks.
 *
 * @module llm-client
 */

import {
  getModelCapabilities,
  resolveThinkingLevel,
  buildThinkingRequest,
  isTemperatureSupported,
  chatOutputTokens,
  anthropicOutputTokens,
} from './model-capabilities.js';
import { getProviderPreset } from './providers.js';
import { withModelRetry } from './model-retry.js';

/**
 * Strips <think>...</think> tags and reasoning artifacts from LLM responses.
 * Applied to ALL backends as a universal safety net.
 *
 * Multi-pass regex strategy:
 *   Pass 1: Remove complete <think>...</think> blocks (multiline-safe)
 *   Pass 2: Remove orphaned </think> closing tags
 *   Pass 3: Remove orphaned <think> opening tags
 *   Pass 4: Trim whitespace and collapse excessive newlines
 *
 * @param {string} text - Raw LLM response text
 * @param {function} [log] - Optional logging callback (message, type)
 * @returns {string} Cleaned text with reasoning artifacts removed
 */
export function stripThinkTags(text, log) {
  if (!text) return text;

  let cleaned = text;
  let hadTags = false;

  // Pass 1: Strip complete <think>...</think> blocks (including multiline)
  const pass1 = cleaned.replace(/<think>[\s\S]*?<\/think>/gi, '');
  if (pass1 !== cleaned) hadTags = true;
  cleaned = pass1;

  // Pass 2: Strip orphaned </think> tags (closing without opening)
  const pass2 = cleaned.replace(/<\/think>/gi, '');
  if (pass2 !== cleaned) hadTags = true;
  cleaned = pass2;

  // Pass 3: Strip orphaned <think> tags (opening without closing)
  const pass3 = cleaned.replace(/<think>/gi, '');
  if (pass3 !== cleaned) hadTags = true;
  cleaned = pass3;

  // Pass 4: Trim whitespace and collapse 3+ newlines to 2
  cleaned = cleaned.trim().replace(/\n{3,}/g, '\n\n');

  if (hadTags && typeof log === 'function') {
    log('Cleaned reasoning artifacts from response', 'info');
  }

  return cleaned;
}

/**
 * Strips common markdown formatting artifacts from LLM responses.
 * Used as a post-processing safety net for amendment-mode responses
 * where the output will be inserted as plain text into Word documents.
 *
 * Removes:
 *   - Bold markers: **text** -> text
 *   - Italic markers: *text* -> text (but not bullet-point asterisks at line start)
 *   - Heading markers: ### heading -> heading
 *   - Inline code: `code` -> code
 *   - Code fences: ```...``` -> content only
 *
 * Does NOT remove:
 *   - Numbered lists (1. 2. 3.) -- these are common in contracts
 *   - Horizontal rules (---) -- could be intentional
 *   - Links [text](url) -- rare in contracts, leave as-is
 *
 * @param {string} text - LLM response text potentially containing markdown
 * @param {function} [log] - Optional logging callback (message, type)
 * @returns {string} Text with markdown formatting artifacts removed
 */
export function stripMarkdown(text, log) {
  if (!text) return text;

  let cleaned = text;
  let hadMarkdown = false;

  // Strip code fences (```language ... ```)
  const pass1 = cleaned.replace(/```[\s\S]*?```/g, (match) => {
    // Extract content between fences, removing the fence lines themselves
    const lines = match.split('\n');
    // Remove first line (```lang) and last line (```)
    return lines.slice(1, -1).join('\n');
  });
  if (pass1 !== cleaned) hadMarkdown = true;
  cleaned = pass1;

  // Strip heading markers (### at start of line)
  const pass2 = cleaned.replace(/^#{1,6}\s+/gm, '');
  if (pass2 !== cleaned) hadMarkdown = true;
  cleaned = pass2;

  // Strip bold markers (**text** or __text__)
  const pass3 = cleaned.replace(/\*\*(.+?)\*\*/g, '$1').replace(/__(.+?)__/g, '$1');
  if (pass3 !== cleaned) hadMarkdown = true;
  cleaned = pass3;

  // Strip italic markers (*text* or _text_) — but NOT bullet-point asterisks at line start
  // Only match *text* that is NOT at the start of a line (bullet points)
  const pass4 = cleaned.replace(/(?<!^)(?<![\n])\*([^\s*][^*]*?)\*/gm, '$1');
  if (pass4 !== cleaned) hadMarkdown = true;
  cleaned = pass4;

  // Strip bullet-point asterisks at line start (* item -> item)
  const pass5 = cleaned.replace(/^\*\s+/gm, '');
  if (pass5 !== cleaned) hadMarkdown = true;
  cleaned = pass5;

  // Strip inline code backticks (`code` -> code)
  const pass6 = cleaned.replace(/`([^`]+)`/g, '$1');
  if (pass6 !== cleaned) hadMarkdown = true;
  cleaned = pass6;

  if (hadMarkdown && typeof log === 'function') {
    log('Stripped markdown formatting from response', 'info');
  }

  return cleaned;
}

/**
 * Strips chunk delimiter markers that the LLM may echo from the prompt.
 *
 * During whole-document processing, the orchestrator wraps chunk text in
 * delimiter markers ([AMEND THIS TEXT]...[END TEXT] and
 * [CONTEXT - DO NOT AMEND]...[END CONTEXT]). LLMs sometimes echo these
 * markers in their output. This function removes them as a safety net.
 *
 * @param {string} text - LLM response text potentially containing delimiter markers
 * @param {function} [log] - Optional logging callback (message, type)
 * @returns {string} Text with delimiter markers removed
 */
export function stripChunkDelimiters(text, log) {
  if (!text) return text;

  let cleaned = text;
  let hadDelimiters = false;

  // Remove all four delimiter markers (case-insensitive, with optional surrounding whitespace on the line)
  const markers = [
    /^\s*\[AMEND THIS TEXT\]\s*$/gmi,
    /^\s*\[END TEXT\]\s*$/gmi,
    /^\s*\[CONTEXT\s*-\s*DO NOT AMEND\]\s*$/gmi,
    /^\s*\[END CONTEXT\]\s*$/gmi,
  ];

  for (const marker of markers) {
    const pass = cleaned.replace(marker, '');
    if (pass !== cleaned) hadDelimiters = true;
    cleaned = pass;
  }

  // Collapse any resulting triple+ newlines to double
  cleaned = cleaned.replace(/\n{3,}/g, '\n\n').trim();

  if (hadDelimiters && typeof log === 'function') {
    log('Stripped chunk delimiter markers from response', 'info');
  }

  return cleaned;
}

/**
 * Incremental <think>...</think> demultiplexer for streamed tokens.
 *
 * Reasoning models emit their chain-of-thought either in a separate
 * reasoning field (`reasoning_content`, `reasoning`, or `reasoning_details`
 * — handled by the SSE parsers) or inline in the content wrapped in
 * <think> tags. This demux routes streamed content tokens
 * to onContent and inline think-tag content to onReasoning as they arrive,
 * holding back partial tag suffixes across token boundaries.
 *
 * Mirrors stripThinkTags semantics: a never-closed <think> leaves its text in
 * the reasoning channel (the tag itself is never emitted to content).
 *
 * @param {object} handlers
 * @param {function} [handlers.onContent] - Receives answer-text deltas
 * @param {function} [handlers.onReasoning] - Receives thinking deltas
 * @returns {{ push: function(string), flush: function() }}
 */
export function createStreamDemux({ onContent, onReasoning } = {}) {
  let buffer = '';
  let inThink = false;

  const emit = (text, toReasoning) => {
    if (!text) return;
    if (toReasoning) {
      if (typeof onReasoning === 'function') onReasoning(text);
    } else if (typeof onContent === 'function') {
      onContent(text);
    }
  };

  // Longest k such that `text` ends with a k-char prefix of `tag`
  // (case-insensitive) — those chars may be the start of a tag split
  // across tokens and must be held back for the next push.
  function suffixHold(text, tag) {
    const lower = text.toLowerCase();
    for (let k = Math.min(tag.length - 1, text.length); k > 0; k--) {
      if (lower.endsWith(tag.slice(0, k))) return k;
    }
    return 0;
  }

  return {
    push(token) {
      buffer += token;
      for (;;) {
        const tag = inThink ? '</think>' : '<think>';
        const idx = buffer.toLowerCase().indexOf(tag);
        if (idx === -1) {
          const hold = suffixHold(buffer, tag);
          emit(buffer.slice(0, buffer.length - hold), inThink);
          buffer = buffer.slice(buffer.length - hold);
          return;
        }
        emit(buffer.slice(0, idx), inThink);
        buffer = buffer.slice(idx + tag.length);
        inThink = !inThink;
      }
    },
    flush() {
      if (buffer) emit(buffer, inThink);
      buffer = '';
      inThink = false;
    },
  };
}

/**
 * Joins a base URL, the provider's API prefix, and an endpoint path.
 * Trailing slashes on the base are stripped, and a base that ALREADY ends
 * with the API prefix is not suffixed again — users entering the full
 * endpoint (e.g. https://host/v1 with the default apiPath) get
 * https://host/v1/chat/completions, not a double /v1/v1 404.
 *
 * @param {string} baseUrl - Configured endpoint (proxy path or absolute URL)
 * @param {string} apiPath - API prefix (e.g. '/v1' or '/api/paas/v4')
 * @param {string} endpoint - Final path segment (e.g. '/chat/completions')
 * @returns {string}
 * @private
 */
function joinApiUrl(baseUrl, apiPath, endpoint) {
  const base = String(baseUrl || '').replace(/\/+$/, '');
  const prefix = apiPath.startsWith('/') ? apiPath : `/${apiPath}`;
  const withPrefix = base.endsWith(prefix) ? base : base + prefix;
  return withPrefix + endpoint;
}

/** Anthropic Messages API protocol version header value. */
const ANTHROPIC_VERSION = '2023-06-01';

/**
 * True when this config targets the Anthropic Messages API rather than an
 * OpenAI-compatible endpoint: either the provider preset declares
 * apiFormat 'anthropic' (the `claude` preset) or the caller passes it
 * explicitly (tests, custom relays).
 *
 * @param {object} config - Backend configuration
 * @returns {boolean}
 * @private
 */
function isAnthropicConfig(config) {
  if (config && config.apiFormat === 'anthropic') return true;
  const preset = config && config.provider ? getProviderPreset(config.provider) : null;
  return !!(preset && preset.apiFormat === 'anthropic');
}

/**
 * Builds the auth/version headers for one request. Anthropic authenticates
 * with `x-api-key` plus a pinned `anthropic-version`;
 * `anthropic-dangerous-direct-browser-access` opts the API into browser CORS
 * (the user entered the key into this add-in deliberately). Every other
 * provider uses a Bearer token.
 *
 * @param {object} config - Backend configuration
 * @param {object} base - Headers to start from
 * @returns {object}
 * @private
 */
function _buildAuthHeaders(config, base) {
  const headers = { ...base };
  if (isAnthropicConfig(config)) {
    headers['anthropic-version'] = ANTHROPIC_VERSION;
    headers['anthropic-dangerous-direct-browser-access'] = 'true';
    if (config.apiKey) headers['x-api-key'] = config.apiKey;
  } else if (config.apiKey) {
    headers['Authorization'] = `Bearer ${config.apiKey}`;
  }
  return headers;
}

/**
 * Private helper to build the request URL and headers for chat completions
 * (or the Anthropic messages endpoint for the Claude preset).
 *
 * The API prefix comes from config.apiPath (default '/v1'). Most providers
 * serve OpenAI-compatible endpoints under /v1, but some use a different
 * prefix (e.g. Zhipu GLM: /api/paas/v4) -- configured per provider preset.
 *
 * @param {object} config - Backend configuration
 * @returns {{ url: string, headers: object }}
 */
function buildRequestConfig(config) {
  const endpoint = isAnthropicConfig(config) ? '/messages' : '/chat/completions';
  const url = joinApiUrl(config.url, config.apiPath || '/v1', endpoint);
  const headers = _buildAuthHeaders(config, { 'Content-Type': 'application/json' });
  return { url, headers };
}

/**
 * Builds optional generation parameters for OpenAI-compatible chat requests.
 * Invalid or missing settings use the application defaults.
 *
 * Thinking and Temperature are translated through the model capability
 * profile (model-capabilities.js): each known provider/model pair maps the
 * canonical level to its documented wire fields (reasoning_effort,
 * thinking.type, enable_thinking + thinking_token_budget, ...), and
 * Temperature is only sent when the profile says the model accepts it at
 * the selected level. Unknown models keep the generic behavior: Temperature
 * plus reasoning_effort for explicit low/medium/high levels, and no
 * reasoning field at the neutral default (some backends reject it).
 *
 * `max_tokens` is sent only when a budget is known: the configured
 * `config.maxTokens`, or a profile's built-in budget for models that count
 * thinking towards the output limit. Otherwise the provider default applies.
 *
 * @param {object} config - Backend configuration (provider, model, thinkingLevel, temperature)
 * @returns {object} Generation fields to merge into the request body
 * @private
 */
function buildGenerationParams(config) {
  const profile = getModelCapabilities(config.provider, config.model);
  const level = resolveThinkingLevel(profile, config.thinkingLevel);
  const params = { ...buildThinkingRequest(profile, level) };
  const maxTokens = chatOutputTokens(profile, level, config.maxTokens);
  if (maxTokens) params.max_tokens = maxTokens;
  if (isTemperatureSupported(profile, level)) {
    params.temperature = Number.isFinite(config.temperature) && config.temperature >= 0 && config.temperature <= 2
      ? config.temperature
      : 1;
  }
  return params;
}

/**
 * Reads the reasoning text from a chat-completion message or streaming
 * delta. Backends disagree on the field: DeepSeek/Qwen emit
 * `reasoning_content`, vLLM's newer parser emits `reasoning`, and some
 * gateways use an OpenAI-style `reasoning_details` array of
 * { type: 'reasoning.text', text } entries.
 *
 * @param {object} [message] - Response message or streaming delta
 * @returns {string} Reasoning text ('' when absent)
 * @private
 */
function _extractReasoning(message) {
  if (!message || typeof message !== 'object') return '';
  if (typeof message.reasoning_content === 'string') return message.reasoning_content;
  if (typeof message.reasoning === 'string') return message.reasoning;
  if (Array.isArray(message.reasoning_details)) {
    return message.reasoning_details
      .map((detail) => (detail && typeof detail.text === 'string' ? detail.text : ''))
      .join('');
  }
  return '';
}

// Relays can under-report a reply that ran to the limit by a few tokens (the
// final chunk is not always counted). Anything this close to the requested
// budget counts as exhausted, not as an early stop worth another attempt.
const NEARLY_EXHAUSTED_RATIO = 0.9;

/**
 * Builds the error for a finished response that was cut off by an output
 * token limit. A length-truncated amendment or comment flowing into the diff
 * pipeline would be applied as if it were complete — refuse instead.
 *
 * Token usage, where the backend reports it, separates an exhausted budget
 * from an early stop, and the two call for different remedies. Thinking that
 * used up the budget needs a larger budget or a lower effort level, which is
 * why "reduce the scope" alone is poor advice for a one-sentence edit. A
 * reply that stopped short of the requested budget was capped by the
 * provider or interrupted, which is worth one more attempt.
 *
 * @param {object} details
 * @param {string} details.finishReason - Raw stop field, e.g. "finish_reason=length"
 * @param {number} [details.maxTokens] - Budget sent as max_tokens, if any
 * @param {number|null} [details.completionTokens] - Reported output tokens
 * @param {number|null} [details.reasoningTokens] - Reported thinking tokens
 * @param {boolean} [details.retryOnEarlyStop] - Re-request a reply that stopped short
 * @returns {Error}
 * @private
 */
function _outputTruncatedError({
  finishReason, maxTokens, completionTokens = null, reasoningTokens = null, retryOnEarlyStop = false,
}) {
  const used = Number.isFinite(completionTokens) ? completionTokens : null;
  const thinking = Number.isFinite(reasoningTokens) && reasoningTokens > 0
    ? ` (${reasoningTokens} of them thinking)`
    : '';
  const resize = 'Raise Max output tokens in Settings or choose a lower thinking level.';
  const unset = 'Set Max output tokens in Settings, choose a lower thinking level, or reduce the scope and retry.';
  let message;
  let retryable = false;
  if (used === null) {
    message = maxTokens
      ? `the response ended at an output token limit (max_tokens ${maxTokens}; the backend reported no token usage). `
        + `Thinking and the answer share this budget. ${resize} Reduce the scope and retry.`
      : `the response ended at the provider's default output limit (Claric sent no max_tokens and the backend `
        + `reported no token usage). ${unset}`;
  } else if (maxTokens && used >= maxTokens * NEARLY_EXHAUSTED_RATIO) {
    message = `the response used all ${maxTokens} output tokens allowed by max_tokens${thinking}. `
      + `Thinking and the answer share this budget. ${resize} Reduce the scope and retry.`;
  } else if (maxTokens) {
    message = `the backend stopped after ${used} output tokens${thinking}, short of the ${maxTokens} requested `
      + `(max_tokens). The provider may cap output below the requested budget, or the generation was interrupted. `
      + 'Retry; if it repeats, lower the thinking level.';
    retryable = retryOnEarlyStop;
  } else {
    message = `the backend stopped after ${used} output tokens${thinking}; Claric sent no max_tokens, so the `
      + `provider's default limit applied. ${unset}`;
  }
  return Object.assign(new Error(`LLM output truncated (${finishReason}): ${message}`), {
    outputTruncated: true, retryable, maxTokens, completionTokens: used,
    ...(retryable ? { retryReason: 'output stopped short of its token budget' } : {}),
  });
}

/**
 * Throws when a finished chat-completion response was cut off by an output
 * token limit (see _outputTruncatedError).
 *
 * @param {{finish_reason?: string}} [choice]
 * @param {number} [maxTokens] - Budget the request sent as max_tokens
 * @param {{completion_tokens?: number, completion_tokens_details?: {reasoning_tokens?: number}}} [usage]
 * @private
 */
function _assertNotLengthTruncated(choice, maxTokens, usage) {
  if (choice && choice.finish_reason === 'length') {
    throw _outputTruncatedError({
      finishReason: 'finish_reason=length', maxTokens,
      completionTokens: usage?.completion_tokens,
      reasoningTokens: usage?.completion_tokens_details?.reasoning_tokens,
      retryOnEarlyStop: true,
    });
  }
}

/**
 * A reply the backend cut off short of the requested budget is re-requested
 * once at most: the stop may be a transient drop, but if the provider caps
 * output, repeating a full-length generation would only multiply the wait.
 * Every other failure keeps the caller's retry budget.
 *
 * @returns {function((Error & {outputTruncated?: boolean})): boolean}
 * @private
 */
function _truncationRetryPolicy() {
  let truncationRetries = 0;
  return (error) => error.outputTruncated !== true || truncationRetries++ < 1;
}

/**
 * Reduces a provider's JSON error envelope to its message and error type or code,
 * which is what a person can act on. Any other body passes through unchanged.
 *
 * @param {string} body - Response body text
 * @returns {string}
 * @private
 */
function _providerErrorText(body) {
  try {
    const parsed = JSON.parse(body);
    const error = parsed?.error ?? parsed;
    const message = typeof error === 'string' ? error : error?.message;
    if (typeof message !== 'string' || !message.trim()) return body;
    const kind = [error?.type, error?.code].find((value) => typeof value === 'string' && value);
    return kind ? `${message.trim()} [${kind}]` : message.trim();
  } catch {
    return body;
  }
}

/**
 * Builds the error message for a non-ok response, including a truncated
 * slice of the response body: OpenAI-compatible backends put the actionable
 * detail there (rate-limit reason, unknown model, context-length exceeded),
 * and HTTP/2 often leaves statusText empty — without the body the user just
 * sees "HTTP 429: ". The body is server-controlled text shown to the user,
 * not logged server-side, and never contains the request's credentials.
 *
 * @param {Response} response - A response with ok === false
 * @returns {Promise<string>} e.g. "HTTP 429: rate limited"
 * @private
 */
async function _describeHttpError(response) {
  let detail = '';
  try {
    detail = _providerErrorText((await response.text()).trim()).slice(0, 300).trim();
  } catch {
    // Unreadable body -- the status line alone still beats nothing.
  }
  const statusLine = `HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`;
  return detail ? `${statusLine}: ${detail}` : statusLine;
}

/** Keep HTTP status and Retry-After separate from provider-controlled error text. */
async function _modelHttpError(response) {
  const header = response.headers?.get?.('retry-after');
  let retryAfterMs = 0;
  if (typeof header === 'string' && header.trim()) {
    const seconds = Number(header);
    retryAfterMs = Number.isFinite(seconds)
      ? Math.max(0, seconds * 1000)
      : Math.max(0, Date.parse(header) - Date.now()) || 0;
  }
  return Object.assign(new Error(await _describeHttpError(response)), {
    status: response.status, retryAfterMs,
  });
}

/** Mark network errors at the transport boundary, never arbitrary application TypeErrors. */
async function _modelTransport(operation) {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof TypeError || error.name === 'NetworkError') {
      Object.assign(error, { retryable: true });
    }
    throw error;
  }
}

/** Gateways may report a generation failure inside a successful SSE response. */
function _modelStreamError(error, prefix) {
  const transientCodes = ['upstream_timeout', 'rate_limit_error', 'overloaded_error', 'api_error', 'server_error'];
  return Object.assign(new Error(`${prefix}: ${error?.message || 'unknown'}`), {
    retryable: transientCodes.includes(error?.type) || transientCodes.includes(error?.code),
  });
}

/** Adds a client clock snapshot to the outbound system instructions only. */
function withRuntimeContext(messages) {
  const now = new Date();
  const { timeZone, locale } = new Intl.DateTimeFormat().resolvedOptions();
  const weekday = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'long' }).format(now);
  const offsetMinutes = -now.getTimezoneOffset();
  const absoluteOffset = Math.abs(offsetMinutes);
  const offsetHours = String(Math.floor(absoluteOffset / 60)).padStart(2, '0');
  const offsetRemainder = String(absoluteOffset % 60).padStart(2, '0');
  const offset = `${offsetMinutes < 0 ? '-' : '+'}${offsetHours}:${offsetRemainder}`;
  // Shift the UTC clock fields to local time before attaching the actual offset.
  const localTime = new Date(now.getTime() + offsetMinutes * 60_000).toISOString().slice(0, 19);
  const context = `Claric runtime context at request start\n` +
    `Current local date and time: ${localTime}${offset} (${weekday})\n` +
    `Time zone: ${timeZone}\n` +
    `Regional formatting locale: ${locale}\n` +
    'Use this clock for relative dates unless the task supplies another reference. ' +
    'Use the locale when the task and document leave regional formatting open. ' +
    'Include runtime details only when relevant to the task.';

  const [first, ...rest] = messages;
  if (first?.role !== 'system') return [{ role: 'system', content: context }, ...messages];

  const content = Array.isArray(first.content)
    ? [...first.content, { type: 'text', text: context }]
    : [first.content, context].filter(Boolean).join('\n\n');
  return [{ ...first, content }, ...rest];
}

/**
 * Sends a single-string prompt to the LLM backend as a user message.
 * Use {@link sendMessages} to supply message roles directly.
 *
 * Abort/timeout wiring mirrors sendMessages (WebView2-safe, no
 * AbortSignal.any): the optional external signal aborts the local
 * controller, which aborts the fetch. Aborts from timeout and from the
 * external signal are reported with distinct error names.
 *
 * @param {Object} config - { url, apiKey, model, thinkingLevel, temperature, maxRetries }
 * @param {string} promptText - User-role prompt body
 * @param {function} [log] - Optional logging callback (message, type)
 * @param {AbortSignal} [signal] - Optional abort signal for cancellation
 * @param {number} [timeoutMs=120000] - Per-request timeout in ms
 * @returns {Promise<string>} Cleaned LLM response text
 * @throws {DOMException} AbortError on user cancellation via signal
 * @throws {Error} TimeoutError (error.name === 'TimeoutError') when timeout expires
 */
export async function sendPrompt(config, promptText, log, signal, timeoutMs = 120000) {
  return sendMessages(config, [{ role: 'user', content: promptText }], log, signal, timeoutMs);
}

/**
 * Sends a messages array to the LLM backend, preserving message roles and
 * adding runtime context to the outbound system instructions.
 *
 * Uses a manual AbortController approach instead of AbortSignal.any() for
 * compatibility with Office's WebView2 runtime.
 *
 * Transient HTTP/network failures and timeouts are retried twice by default.
 * config.maxRetries overrides the additional-attempt budget (0 disables it).
 * A reply the backend cut off short of its requested token budget is
 * re-requested once (see _truncationRetryPolicy).
 *
 * @param {Object} config - { url, apiKey, model, thinkingLevel, temperature, maxRetries }
 * @param {Array<{role: string, content: string}>} messages - Chat messages
 * @param {function} [log] - Optional logging callback (message, type)
 * @param {AbortSignal} [signal] - Optional abort signal for cancellation
 * @param {number} [timeoutMs=120000] - Per-request timeout in ms
 * @returns {Promise<string>} Cleaned LLM response text
 * @throws {Error} On non-ok HTTP response or network failure
 * @throws {DOMException} AbortError on user cancellation via signal
 * @throws {Error} TimeoutError (error.name === 'TimeoutError') when timeout expires
 */
export async function sendMessages(config, messages, log, signal, timeoutMs = 120000) {
  const requestMessages = withRuntimeContext(messages);
  return withModelRetry(() => _sendMessagesAttempt(config, requestMessages, log, signal, timeoutMs), {
    maxRetries: config.maxRetries, signal, log, canRetry: _truncationRetryPolicy(),
  });
}

async function _sendMessagesAttempt(config, messages, log, signal, timeoutMs) {
  if (isAnthropicConfig(config)) {
    return _anthropicSend(config, messages, log, signal, timeoutMs);
  }
  const { url, headers } = buildRequestConfig(config);

  const params = buildGenerationParams(config);
  const body = JSON.stringify({
    model: config.model,
    messages: messages,
    stream: false,
    ...params,
  });

  // Create a local AbortController for timeout management
  const localController = new AbortController();
  let timedOut = false;
  const timeoutId = setTimeout(() => {
    timedOut = true;
    localController.abort();
  }, timeoutMs);

  // Wire external signal to trigger local abort (WebView2-safe, no AbortSignal.any)
  let onExternalAbort;
  if (signal) {
    if (signal.aborted) {
      clearTimeout(timeoutId);
      throw new DOMException('The operation was aborted.', 'AbortError');
    }
    onExternalAbort = () => localController.abort();
    signal.addEventListener('abort', onExternalAbort);
  }

  try {
    const response = await _modelTransport(() => fetch(url, {
      method: 'POST',
      headers,
      body,
      signal: localController.signal,
    }));

    if (!response.ok) {
      throw await _modelHttpError(response);
    }

    const data = await _modelTransport(() => response.json());
    const choice = data.choices?.[0];
    _assertNotLengthTruncated(choice, params.max_tokens, data.usage);
    const rawText = choice?.message?.content ?? '';
    return stripThinkTags(rawText, log);
  } catch (err) {
    // Distinguish timeout aborts from user cancellation aborts
    if (timedOut && err.name === 'AbortError') {
      const timeoutErr = new Error(`LLM request timed out after ${Math.round(timeoutMs / 1000)}s`);
      timeoutErr.name = 'TimeoutError';
      throw timeoutErr;
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
    if (signal && onExternalAbort) {
      signal.removeEventListener('abort', onExternalAbort);
    }
  }
}

/**
 * Sends a messages array to the LLM backend with OpenAI-compatible streaming
 * (`stream: true`), preserving system/user roles. Content deltas are demuxed
 * through createStreamDemux: reasoning (the `reasoning_content`/`reasoning`/
 * `reasoning_details` fields plus inline <think> blocks) streams to
 * handlers.onReasoning, answer text to handlers.onContent.
 *
 * If the server ignores `stream: true` and answers with a plain JSON body
 * (non-SSE content type), falls back to reading the whole response and
 * delivering it as a single delta -- so callers get correct output from
 * backends without streaming support.
 *
 * Abort/timeout wiring mirrors sendMessages (WebView2-safe, no AbortSignal.any).
 *
 * Retries transient failures before any content or reasoning is delivered.
 * Partial output is never replayed automatically; callers retain manual retry.
 *
 * @param {Object} config - { url, apiKey, model, apiPath, thinkingLevel, temperature, maxRetries }
 * @param {Array<{role: string, content: string}>} messages - Chat messages
 * @param {function|{onContent?: function, onReasoning?: function}} [handlers] -
 *   A plain function is treated as onContent (legacy shorthand)
 * @param {function} [log] - Optional logging callback (message, type)
 * @param {AbortSignal} [signal] - Optional abort signal for cancellation
 * @param {number} [timeoutMs=120000] - Idle timeout in ms: the request aborts
 *   only when the backend sends no data for this long (a long but actively
 *   streaming generation never trips it)
 * @returns {Promise<{content: string, reasoning: string}>} Full text per channel
 *   (content is think-tag stripped)
 * @throws {Error} On non-ok HTTP response or network failure
 * @throws {DOMException} AbortError on user cancellation via signal
 * @throws {Error} TimeoutError (error.name === 'TimeoutError') when timeout expires
 */
export async function sendMessagesStream(config, messages, handlers, log, signal, timeoutMs = 120000) {
  const requestMessages = withRuntimeContext(messages);
  let emitted = false;
  const onContent = typeof handlers === 'function' ? handlers : handlers?.onContent;
  const onReasoning = typeof handlers === 'function' ? undefined : handlers?.onReasoning;
  const guardedHandlers = {
    onContent: (token) => { emitted = true; if (onContent) onContent(token); },
    onReasoning: (token) => { emitted = true; if (onReasoning) onReasoning(token); },
  };
  const allowTruncationRetry = _truncationRetryPolicy();
  return withModelRetry(() => _sendMessagesStreamAttempt(config, requestMessages, guardedHandlers, log, signal, timeoutMs), {
    maxRetries: config.maxRetries, signal, log, canRetry: (error) => !emitted && allowTruncationRetry(error),
  });
}

async function _sendMessagesStreamAttempt(config, messages, handlers, log, signal, timeoutMs) {
  if (isAnthropicConfig(config)) {
    return _anthropicSendMessagesStream(config, messages, handlers, log, signal, timeoutMs);
  }
  const { url, headers } = buildRequestConfig(config);
  const onContent = typeof handlers === 'function' ? handlers : handlers?.onContent;
  const onReasoning = typeof handlers === 'function' ? undefined : handlers?.onReasoning;
  let full = '';
  let reasoning = '';
  const demux = createStreamDemux({
    onContent: (t) => { full += t; if (onContent) onContent(t); },
    onReasoning: (t) => { reasoning += t; if (onReasoning) onReasoning(t); },
  });

  const params = buildGenerationParams(config);

  const body = JSON.stringify({
    model: config.model,
    messages: messages,
    stream: true,
    ...params,
  });

  const localController = new AbortController();
  let timedOut = false;
  // Idle timeout: the clock resets whenever the backend sends data, so a
  // long-but-active generation (e.g. a large SVG illustration) never trips
  // it -- only a genuinely stalled stream does.
  let timeoutId;
  const armIdleTimeout = () => {
    clearTimeout(timeoutId);
    timeoutId = setTimeout(() => {
      timedOut = true;
      localController.abort();
    }, timeoutMs);
  };
  armIdleTimeout();

  let onExternalAbort;
  if (signal) {
    if (signal.aborted) {
      clearTimeout(timeoutId);
      throw new DOMException('The operation was aborted.', 'AbortError');
    }
    onExternalAbort = () => localController.abort();
    signal.addEventListener('abort', onExternalAbort);
  }

  try {
    const response = await _modelTransport(() => fetch(url, {
      method: 'POST',
      headers,
      body,
      signal: localController.signal,
    }));

    if (!response.ok) {
      throw await _modelHttpError(response);
    }

    // Headers arrived: the backend is alive -- restart the idle clock.
    armIdleTimeout();

    const contentType = response.headers && typeof response.headers.get === 'function'
      ? (response.headers.get('content-type') || '')
      : '';

    // Non-SSE fallback: the backend ignored stream:true and sent plain JSON.
    if (!contentType.includes('text/event-stream') || !response.body || typeof response.body.getReader !== 'function') {
      const data = await _modelTransport(() => response.json());
      _assertNotLengthTruncated(data.choices?.[0], params.max_tokens, data.usage);
      const message = data.choices?.[0]?.message ?? {};
      const reasoningText = _extractReasoning(message);
      if (reasoningText) {
        reasoning += reasoningText;
        if (onReasoning) onReasoning(reasoningText);
      }
      demux.push(message.content ?? '');
      demux.flush();
      return { content: stripThinkTags(full, log), reasoning: reasoning.trim() };
    }

    // SSE parsing: buffer partial lines across chunks, handle `data:` lines
    // and the `[DONE]` terminator.
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let doneReceived = false;
    let finishReason = null;
    let usage = null;
    let malformedDataLines = 0;

    const handleDataLine = (line) => {
      if (doneReceived) return; // stop honoring deltas after [DONE]
      const payload = line.slice(5).trim();
      if (payload === '[DONE]') {
        doneReceived = true;
        return;
      }
      if (!payload) return;
      let json;
      try {
        json = JSON.parse(payload);
      } catch {
        // Incomplete or non-JSON data line -- skip it, but count it: a
        // backend emitting persistent garbage otherwise presents as a
        // mysterious "stream closed early" with no root cause in sight.
        malformedDataLines++;
        return;
      }
      if (json.error) throw _modelStreamError(json.error, 'LLM stream error');
      // Usage arrives in a final, choice-less chunk and only when the
      // backend chooses to send it; it diagnoses a truncated finish.
      if (json.usage && typeof json.usage === 'object') usage = json.usage;
      const choice = json.choices?.[0];
      const delta = choice?.delta ?? choice?.message ?? {};
      if (choice?.finish_reason) finishReason = choice.finish_reason;
      const reasoningToken = _extractReasoning(delta);
      if (reasoningToken) {
        reasoning += reasoningToken;
        if (onReasoning) onReasoning(reasoningToken);
      }
      const token = delta.content ?? '';
      if (token) demux.push(token);
    };

    const drainBuffer = () => {
      let newlineIdx;
      while (!doneReceived && (newlineIdx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newlineIdx).trim();
        buffer = buffer.slice(newlineIdx + 1);
        if (!line.startsWith('data:')) continue;
        handleDataLine(line);
      }
    };

    while (!doneReceived) {
      const { done, value } = await _modelTransport(() => reader.read());
      if (done) break;
      // Data is flowing: restart the idle clock on every received chunk.
      armIdleTimeout();
      buffer += decoder.decode(value, { stream: true });
      drainBuffer();
    }
    // Flush the decoder's multi-byte tail, then drain a final data line
    // that may arrive without a trailing newline.
    buffer += decoder.decode();
    drainBuffer();
    if (!doneReceived && buffer.startsWith('data:')) {
      handleDataLine(buffer.trim());
      buffer = '';
    }
    if (doneReceived && typeof reader.cancel === 'function') {
      // [DONE] received: release the keep-alive body instead of leaving
      // the reader open.
      Promise.resolve(reader.cancel()).catch(() => {});
    }
    if (malformedDataLines > 0 && typeof log === 'function') {
      log(`SSE stream: skipped ${malformedDataLines} malformed data line(s) from the backend`, 'warning');
    }
    if (!doneReceived && !finishReason) {
      // Neither terminator arrived: the stream was cut short (proxy close,
      // network drop). Returning the partial text would present a half
      // answer — or worse, apply half an amendment — as if complete.
      throw Object.assign(new Error(
        'LLM stream closed before completion (no [DONE] marker or finish_reason) — ' +
        'the output may be truncated. Retry the request.' +
        (malformedDataLines > 0 ? ` (${malformedDataLines} malformed data line(s) were skipped.)` : '')
      ), { retryable: true });
    }
    // A stream that terminates cleanly but with finish_reason=length is
    // still truncated: the model hit its max token limit mid-amendment.
    // Same refusal as the non-streaming paths.
    _assertNotLengthTruncated({ finish_reason: finishReason }, params.max_tokens, usage);

    demux.flush();
    return { content: stripThinkTags(full, log), reasoning: reasoning.trim() };
  } catch (err) {
    localController.abort();
    if (timedOut && err.name === 'AbortError') {
      const timeoutErr = new Error(`LLM request timed out: no output from the model for ${Math.round(timeoutMs / 1000)}s`);
      timeoutErr.name = 'TimeoutError';
      throw timeoutErr;
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
    if (signal && onExternalAbort) {
      signal.removeEventListener('abort', onExternalAbort);
    }
  }
}

/**
 * Sends a prompt to the LLM backend with streaming. Thin wrapper over
 * sendMessagesStream for single-string prompts.
 *
 * @param {Object} config - { url, apiKey, model, apiPath, thinkingLevel, temperature }
 * @param {string} promptText - The prompt text to send
 * @param {function|{onContent?: function, onReasoning?: function}} [handlers] -
 *   A plain function is treated as onContent (legacy shorthand)
 * @param {function} [log] - Optional logging callback (message, type)
 * @param {AbortSignal} [signal] - Optional abort signal for cancellation
 * @param {number} [timeoutMs=120000] - Per-request timeout in ms
 * @returns {Promise<string>} The full cleaned response text (think tags stripped)
 */
export async function sendPromptStream(config, promptText, handlers, log, signal, timeoutMs = 120000) {
  const { content } = await sendMessagesStream(
    config,
    [{ role: 'user', content: promptText }],
    handlers,
    log,
    signal,
    timeoutMs
  );
  return content;
}

// ============================================================================
// Anthropic Messages API transport (the `claude` provider preset)
// ============================================================================
//
// The Messages API differs from chat completions in five ways that matter
// here: `max_tokens` is required, `system` is a top-level field, responses
// are `content` block arrays (text/thinking blocks instead of a message
// string), streaming arrives as typed block events rather than chat deltas,
// and the temperature range is 0-1. Tool USE is not translated: the agent
// loop describes tools in the system prompt (tool-registry.js) instead of
// using a body field, so plain text exchange is all the loop needs.

/**
 * The max_tokens an Anthropic request carries: a configured output budget
 * (config.maxTokens), otherwise the budget implied by the thinking mapping
 * (anthropicOutputTokens, which is never absent, so the required field is
 * always set).
 *
 * @param {object} config - Backend configuration
 * @returns {number}
 * @private
 */
function _anthropicRequestMaxTokens(config) {
  const profile = getModelCapabilities(config.provider, config.model);
  const level = resolveThinkingLevel(profile, config.thinkingLevel);
  return chatOutputTokens(profile, level, config.maxTokens)
    ?? anthropicOutputTokens(buildThinkingRequest(profile, level));
}

/**
 * Translates one OpenAI-style message content (string or parts array) into
 * Anthropic form. Text parts pass through; image_url parts become Anthropic
 * image blocks (base64 data URLs are unpacked, remote URLs referenced).
 *
 * @param {string|Array} content
 * @returns {string|Array}
 * @private
 */
function _anthropicContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part) => {
    if (!part || typeof part !== 'object') return null;
    if (part.type === 'text') return { type: 'text', text: part.text || '' };
    if (part.type === 'image_url' && part.image_url && typeof part.image_url.url === 'string') {
      const url = part.image_url.url;
      const dataMatch = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/is.exec(url);
      if (dataMatch) {
        return { type: 'image', source: { type: 'base64', media_type: dataMatch[1], data: dataMatch[2] } };
      }
      return { type: 'image', source: { type: 'url', url } };
    }
    return null;
  }).filter(Boolean);
}

/** Extracts concatenated text from an array-valued system message. */
function _anthropicTextOnly(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n');
}

/**
 * Builds an Anthropic Messages request body from OpenAI-style messages.
 * System messages join into the top-level `system` field; user/assistant
 * roles pass through (anything else becomes a user turn). Thinking/effort
 * fields come from the model capability profile; temperature is clamped to
 * Anthropic's 0-1 range and only sent when the profile allows it.
 *
 * @param {object} config - Backend configuration
 * @param {Array<{role: string, content: string|Array}>} messages
 * @param {boolean} stream
 * @returns {string} JSON body
 * @private
 */
function _buildAnthropicBody(config, messages, stream) {
  const profile = getModelCapabilities(config.provider, config.model);
  const level = resolveThinkingLevel(profile, config.thinkingLevel);
  const thinkingRequest = buildThinkingRequest(profile, level);

  const systemParts = [];
  const outMessages = [];
  for (const message of messages) {
    if (message.role === 'system') {
      const text = _anthropicTextOnly(message.content);
      if (text) systemParts.push(text);
      continue;
    }
    outMessages.push({
      role: message.role === 'assistant' ? 'assistant' : 'user',
      content: _anthropicContent(message.content),
    });
  }

  const body = {
    model: config.model,
    max_tokens: _anthropicRequestMaxTokens(config),
    messages: outMessages,
    stream,
    ...thinkingRequest,
  };
  if (systemParts.length > 0) body.system = systemParts.join('\n\n');
  if (isTemperatureSupported(profile, level)) {
    const temperature = Number.isFinite(config.temperature) ? config.temperature : 1;
    body.temperature = Math.min(Math.max(temperature, 0), 1);
  }
  return JSON.stringify(body);
}

/**
 * Splits an Anthropic response (or message payload) into answer text and
 * thinking text by content block type.
 *
 * @param {object} data - Anthropic message object ({ content: [...] })
 * @returns {{ text: string, reasoning: string }}
 * @private
 */
function _anthropicExtract(data) {
  const blocks = data && Array.isArray(data.content) ? data.content : [];
  let text = '';
  let reasoning = '';
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text') text += block.text || '';
    else if (block.type === 'thinking') reasoning += block.thinking || '';
  }
  return { text, reasoning };
}

/**
 * Anthropic's truncation signal is stop_reason 'max_tokens' (the
 * finish_reason 'length' equivalent): refuse half output the same way.
 * The Messages API reports it only once the budget is used up, so unlike a
 * relay's finish_reason=length it is never worth another attempt.
 *
 * @param {{stop_reason?: string, usage?: {output_tokens?: number}}} [data]
 * @param {number} [maxTokens] - Budget the request sent as max_tokens
 * @private
 */
function _assertAnthropicNotTruncated(data, maxTokens) {
  if (data && data.stop_reason === 'max_tokens') {
    throw _outputTruncatedError({
      finishReason: 'stop_reason=max_tokens', maxTokens, completionTokens: data.usage?.output_tokens,
    });
  }
}

/**
 * Non-streaming Anthropic messages call, used by sendPrompt/sendMessages.
 * Abort/timeout wiring mirrors sendMessages (WebView2-safe).
 *
 * @returns {Promise<string>} Cleaned answer text
 * @private
 */
async function _anthropicSend(config, messages, log, signal, timeoutMs) {
  const { url, headers } = buildRequestConfig(config);
  const body = _buildAnthropicBody(config, messages, false);

  const localController = new AbortController();
  let timedOut = false;
  const timeoutId = setTimeout(() => {
    timedOut = true;
    localController.abort();
  }, timeoutMs);

  let onExternalAbort;
  if (signal) {
    if (signal.aborted) {
      clearTimeout(timeoutId);
      throw new DOMException('The operation was aborted.', 'AbortError');
    }
    onExternalAbort = () => localController.abort();
    signal.addEventListener('abort', onExternalAbort);
  }

  try {
    const response = await _modelTransport(() => fetch(url, {
      method: 'POST',
      headers,
      body,
      signal: localController.signal,
    }));

    if (!response.ok) {
      throw await _modelHttpError(response);
    }

    const data = await _modelTransport(() => response.json());
    _assertAnthropicNotTruncated(data, _anthropicRequestMaxTokens(config));
    return stripThinkTags(_anthropicExtract(data).text, log);
  } catch (err) {
    if (timedOut && err.name === 'AbortError') {
      const timeoutErr = new Error(`LLM request timed out after ${Math.round(timeoutMs / 1000)}s`);
      timeoutErr.name = 'TimeoutError';
      throw timeoutErr;
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
    if (signal && onExternalAbort) {
      signal.removeEventListener('abort', onExternalAbort);
    }
  }
}

/**
 * Streaming Anthropic messages call, dispatched from sendMessagesStream.
 * Parses the typed block events (`content_block_delta` with text_delta /
 * thinking_delta, `message_delta.stop_reason`, `message_stop`), tolerating
 * an OpenAI-style `[DONE]` terminator for translated relays. Idle-timeout
 * and abort wiring mirror the OpenAI-compatible stream path.
 *
 * @returns {Promise<{content: string, reasoning: string}>}
 * @private
 */
async function _anthropicSendMessagesStream(config, messages, handlers, log, signal, timeoutMs) {
  const { url, headers } = buildRequestConfig(config);
  const onContent = typeof handlers === 'function' ? handlers : handlers?.onContent;
  const onReasoning = typeof handlers === 'function' ? undefined : handlers?.onReasoning;
  let full = '';
  let reasoning = '';
  const demux = createStreamDemux({
    onContent: (t) => { full += t; if (onContent) onContent(t); },
    onReasoning: (t) => { reasoning += t; if (onReasoning) onReasoning(t); },
  });

  const body = _buildAnthropicBody(config, messages, true);

  const localController = new AbortController();
  let timedOut = false;
  let timeoutId;
  const armIdleTimeout = () => {
    clearTimeout(timeoutId);
    timeoutId = setTimeout(() => {
      timedOut = true;
      localController.abort();
    }, timeoutMs);
  };
  armIdleTimeout();

  let onExternalAbort;
  if (signal) {
    if (signal.aborted) {
      clearTimeout(timeoutId);
      throw new DOMException('The operation was aborted.', 'AbortError');
    }
    onExternalAbort = () => localController.abort();
    signal.addEventListener('abort', onExternalAbort);
  }

  try {
    const response = await _modelTransport(() => fetch(url, {
      method: 'POST',
      headers,
      body,
      signal: localController.signal,
    }));

    if (!response.ok) {
      throw await _modelHttpError(response);
    }

    armIdleTimeout();

    const contentType = response.headers && typeof response.headers.get === 'function'
      ? (response.headers.get('content-type') || '')
      : '';

    // Non-SSE fallback: a relay answered with a plain JSON message object.
    if (!contentType.includes('text/event-stream') || !response.body || typeof response.body.getReader !== 'function') {
      const data = await _modelTransport(() => response.json());
      _assertAnthropicNotTruncated(data, _anthropicRequestMaxTokens(config));
      const extracted = _anthropicExtract(data);
      if (extracted.reasoning) {
        reasoning += extracted.reasoning;
        if (onReasoning) onReasoning(extracted.reasoning);
      }
      demux.push(extracted.text);
      demux.flush();
      return { content: stripThinkTags(full, log), reasoning: reasoning.trim() };
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let doneReceived = false;
    let stopReason = null;
    let outputTokens = null;
    let malformedDataLines = 0;

    const handleDataLine = (line) => {
      if (doneReceived) return;
      const payload = line.slice(5).trim();
      if (payload === '[DONE]') { // translated relays may keep the OpenAI marker
        doneReceived = true;
        return;
      }
      if (!payload) return;
      let json;
      try {
        json = JSON.parse(payload);
      } catch {
        malformedDataLines++;
        return;
      }
      switch (json.type) {
      case 'content_block_delta': {
        const delta = json.delta || {};
        if (delta.type === 'text_delta' && delta.text) demux.push(delta.text);
        else if (delta.type === 'thinking_delta' && delta.thinking) {
          reasoning += delta.thinking;
          if (onReasoning) onReasoning(delta.thinking);
        }
        break;
      }
      case 'message_delta':
        if (json.delta && json.delta.stop_reason) stopReason = json.delta.stop_reason;
        // The final count rides along with the stop reason.
        if (Number.isFinite(json.usage?.output_tokens)) outputTokens = json.usage.output_tokens;
        break;
      case 'message_stop':
        doneReceived = true;
        break;
      case 'error':
        throw _modelStreamError(json.error, 'Anthropic stream error');
      default:
        break; // message_start, content_block_start/stop, ping, signatures
      }
    };

    const drainBuffer = () => {
      let newlineIdx;
      while (!doneReceived && (newlineIdx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newlineIdx).trim();
        buffer = buffer.slice(newlineIdx + 1);
        if (!line.startsWith('data:')) continue;
        handleDataLine(line);
      }
    };

    while (!doneReceived) {
      const { done, value } = await _modelTransport(() => reader.read());
      if (done) break;
      armIdleTimeout();
      buffer += decoder.decode(value, { stream: true });
      drainBuffer();
    }
    buffer += decoder.decode();
    drainBuffer();
    if (!doneReceived && buffer.startsWith('data:')) {
      handleDataLine(buffer.trim());
      buffer = '';
    }
    if (doneReceived && typeof reader.cancel === 'function') {
      Promise.resolve(reader.cancel()).catch(() => {});
    }
    if (malformedDataLines > 0 && typeof log === 'function') {
      log(`SSE stream: skipped ${malformedDataLines} malformed data line(s) from the backend`, 'warning');
    }
    if (!doneReceived && !stopReason) {
      throw Object.assign(new Error(
        'LLM stream closed before completion (no message_stop or stop_reason) — ' +
        'the output may be truncated. Retry the request.' +
        (malformedDataLines > 0 ? ` (${malformedDataLines} malformed data line(s) were skipped.)` : '')
      ), { retryable: true });
    }
    _assertAnthropicNotTruncated(
      { stop_reason: stopReason, usage: { output_tokens: outputTokens } }, _anthropicRequestMaxTokens(config));

    demux.flush();
    return { content: stripThinkTags(full, log), reasoning: reasoning.trim() };
  } catch (err) {
    localController.abort();
    if (timedOut && err.name === 'AbortError') {
      const timeoutErr = new Error(`LLM request timed out: no output from the model for ${Math.round(timeoutMs / 1000)}s`);
      timeoutErr.name = 'TimeoutError';
      throw timeoutErr;
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
    if (signal && onExternalAbort) {
      signal.removeEventListener('abort', onExternalAbort);
    }
  }
}

// Bounds the Settings-page connection probe: a hung backend must surface a
// reportable timeout instead of leaving the status dot on "Connecting"
// forever. Generous enough for a cold-starting local Ollama.
const CONNECTION_TEST_TIMEOUT_MS = 30000;

/**
 * Tests connection to the configured LLM backend and retrieves model list.
 * Uses the OpenAI-compatible models endpoint (prefix from config.apiPath,
 * default /v1) for all providers.
 *
 * @param {object} config - Backend configuration
 * @param {string} config.url - Base URL (proxy path or provider origin)
 * @param {string} [config.apiPath='/v1'] - API prefix (e.g. '/api/paas/v4')
 * @param {string} config.apiKey - API key (empty string if not required)
 * @returns {Promise<{connected: boolean, models: Array<{id: string}>}>}
 * @throws {Error} On non-ok HTTP response or network failure
 * @throws {Error} TimeoutError (error.name === 'TimeoutError') when the
 *   backend does not answer within 30s
 */
export async function testConnection(config) {
  const url = joinApiUrl(config.url, config.apiPath || '/v1', '/models');

  const headers = _buildAuthHeaders(config, { Accept: 'application/json' });

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), CONNECTION_TEST_TIMEOUT_MS);

  let response;
  try {
    response = await fetch(url, { method: 'GET', headers, signal: controller.signal });
  } catch (err) {
    if (err.name === 'AbortError') {
      const timeoutErr = new Error(
        `Connection test timed out after ${CONNECTION_TEST_TIMEOUT_MS / 1000}s`
      );
      timeoutErr.name = 'TimeoutError';
      throw timeoutErr;
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
  }

  if (!response.ok) {
    throw new Error(await _describeHttpError(response));
  }

  const data = await response.json();
  const models = (data.data || []).map((m) => ({ id: m.id }));
  return { connected: true, models };
}
