# Changelog

All notable changes to Claric are documented here. The format is a loose
Keep-a-Changelog style; versions track `package.json` and the `v*` git tags
that drive the GHCR image publish in CI.

## [Unreleased]

### Added

- **Dark theme** — Settings → General → Appearance offers Match Office
  (default), Light, or Dark. Match Office follows Word's theme, falling back
  to the system color scheme when Word reports none.
- **Message actions** — copy any request or answer; Edit puts a past request
  back into the composer; failed or cancelled answers offer Retry, which
  re-sends the request without touching an in-progress draft.
- **Jump to latest** — streaming output no longer pulls the view down while
  you read earlier messages; a button returns to the newest output.
- **Esc stops a running turn** from the chat (the Stop button says so).
- The work log shows live elapsed time ("Working… 12s").
- **Max output tokens** (Settings → General → Thinking and temperature) sets
  the `max_tokens` sent for a configuration. Leave it empty to use the
  model's built-in budget or the provider default. The Chat history budget
  help text now states that it is the input side only.

### Changed

- The unsent composer draft is saved per document and restored after a
  taskpane reload; ↑/↓ prompt recall also survives reloads.
- Production CSS is compacted (comments and whitespace only), so the
  taskpane bundle is smaller than before these features were added.

### Fixed

- A reply cut off by an output token limit (`finish_reason=length`) now
  reports the budget Claric requested and the tokens the backend used,
  including the thinking share. Before, every case claimed the model's limit
  was reached and advised a smaller selection, which was wrong when thinking
  used up the budget or when a gateway stopped the reply early. A reply that
  stopped short of the requested budget is re-requested once.

## [1.1.0] — 2026-11-21

### Changed

- Composer pills read cleaner: the model pill shows only the model id (no
  provider/profile prefix) and the thinking pill drops its icon, leaving the
  level name alone.

### Fixed

- Clicking the thinking pill again (or anywhere on it) now reliably toggles
  its level menu. Clicks landing on the pill's inner label span were counted
  as outside clicks, closing the menu in the same event that opened it, so
  the pill appeared unresponsive.

### Added

- **Document writing settings** — choose and lock a document type, writing style,
  and output language. Users can request detection suggestions or opt in to
  automatic updates of unlocked settings.
- **Document type in ChatBox** — see the current and detected types, set the
  type manually, or refresh detection without overwriting a locked choice.
- **Model switching and thinking levels from the composer** — two composer
  pills replace the jump to Settings. The model pill opens a popover with the
  provider's model list (cached from the connection probe) plus an Open
  settings entry; a separate thinking pill shows the current level and opens
  the capability-aware thinking-level options for the configured model.
  Picks commit immediately (persisted, pills refreshed, applied from the
  next message) and are mirrored into the Settings form so later edits there
  cannot resurrect the previous values. Keyboard navigation (arrows + Enter),
  Escape/outside-click closing, and a fallback to Settings when no catalog is
  wired keep the old behavior available.
- **Chat questions can see the shared Word window** — while sharing is on,
  each Q&A turn attaches one fresh frame to its normal streaming request.
  A message such as "拉起窗口共享请求" or "What is on my screen?" answers in
  chat and opens the share prompt first; only the user's click starts
  sharing. Declined sharing, failed frames, and models that reject images
  are stated to the model as text so it cannot claim to have seen the window.
  Questions with library files attach no frame.

- **Revision-aware repeated editing** — new rounds read the current Word
  draft without accepting or rejecting existing tracked changes. Selection,
  chunked document, and addressable prose edits share revision-aware text
  baselines; ordinary insertion/deletion revisions no longer make prose
  read-only. A dedicated diff path verifies visible ranges and positions,
  preserves earlier hidden text, and checks the result without destructive
  fallbacks. Proposal fingerprints detect revision acceptance/rejection even
  when visible text stays the same. Moves and structural revision boundaries
  remain protected. Regression coverage includes three consecutive rounds,
  repeated old/current wording, CJK, emoji, and failure/drift handling.

- **Multi-turn conversation continuity with a configurable history budget**
  (`src/lib/conversation-history.js`, `src/taskpane/conversation.js`,
  `src/taskpane/word-actions.js`, `src/lib/tool-loop.js`,
  `src/taskpane/agent-actions.js`, `src/lib/orchestrator.js`,
  `src/lib/comment-request.js`) — same-session history is now sent to the
  model with every request. Previously only the latest message reached it:
  Q&A, task planning, selection/document edits, tables, append, summary,
  comments, chunked runs and retries, and the table/image/MCP tool loops each
  started from a single fresh prompt, so follow-ups like "your second
  suggestion" lost their referent. Each submission snapshots the live session
  into role-preserving `user`/`assistant` messages (proposal status, pending
  vs applied, is carried truthfully; failed/cancelled partial output is
  excluded; attachment names are metadata only), and every producer thread
  composes it ahead of the current request via `withConversationHistory`.
  The snapshot is taken per submission, so retries and late responses cannot
  pick up later turns, and switching/restoring sessions invalidates the
  outgoing turn (abort reaches the transport, stale answers are neither
  persisted nor reused as context). History size is bounded by
  **Settings → General → Chat history budget (tokens)** (`contextBudgetTokens`,
  default 128,000, clamped 1,000–2,000,000) using a CJK-aware token estimate;
  whole recent turns are kept oldest-out, the newest turn is truncated rather
  than dropped, and every trim is reported in the activity log. Raise the
  budget for 200K–1M-context models; lower it for small local backends.

- **Image model suggestion list with Refresh** (`src/taskpane/ui/settings-view.js`,
  `src/taskpane/taskpane.html`, `tests/settings-image-models.spec.js`) — the
  Image model field is now a combobox like the chat Model field: a **Refresh**
  button queries the selected image provider's own `/models` endpoint (the
  image entry's base URL and key, not the chat backend's), and clicking or
  typing in the field shows a filterable suggestion list. Multi-model gateway
  catalogs are filtered to image-looking ids with a full-list fallback, the
  configured model stays selectable even when unlisted, suggestions cache per
  provider, and stale responses that land after a provider switch are dropped.
  Free-text model ids remain valid.

- **Build fingerprint surfaced in the taskpane Activity log**
  (`webpack.config.cjs`, `src/taskpane/taskpane.js`,
  `tests/build-info.spec.js`) — production builds now emit
  `dist/build-info.json` carrying a 12-char `hash` (content-derived SHA-256 of
  every file in `dist/`), the ISO-8601 UTC `builtAt`, the `mode`, and the
  `appVersion` mirrored from `package.json`. The taskpane fetches it
  fire-and-forget at startup and logs
  `Claric build: <hash> (<appVersion>, <builtAt>)` in the Activity drawer —
  completely silent if the file is missing or unreachable. The hash is stable
  across reruns (filename + digest input, no mtime bias), so it is a reliable
  way to confirm a user is on the latest bundle before triaging an issue.

- **Independent image-generation providers** (`src/lib/image-client.js`,
  `src/lib/image-providers.js`) — image settings are separate from chat-provider
  selection and support OpenAI Images, Zhipu CogView, MiniMax Images, 中科云
  Images (zhongkeyu.com), OpenRouter Images, SiliconFlow Images, and Custom
  OpenAI-compatible endpoints. OpenAI Images, CogView, 中科云, OpenRouter,
  SiliconFlow, and Custom use `/images/generations`; CogView returns a hosted
  URL, while MiniMax uses
  `/image_generation` with `aspect_ratio` and base64 output. The client
  normalizes base64, data-URL, and hosted-URL responses for Word insertion, and
  falls back to the sanitized chat-LLM SVG route when image generation is
  disabled or fails. The Settings connection test performs a small real
  generation.

- **macOS one-click installer** (`installer/macos/`) — `Install-Claric.sh`
  registers any Claric manifest (the static GitHub Pages build by default, or
  a self-hosted one via `--manifest`) as a Word developer add-in by copying it
  into Word's sideload folder
  (`~/Library/Containers/com.microsoft.Word/Data/Documents/wef`) -- the same
  mechanism `office-addin-dev-settings` uses on the Mac -- and generates
  `Claric-Launch.docx` (the same Microsoft template as on Windows), which
  opens Word with the taskpane mounted. Stock macOS tools only, no admin
  rights. `Uninstall-Claric.sh` reverses it, and `npm run install:macos` /
  `uninstall:macos` (plus `npm run sideload` on a Mac) wrap both.

- **Windows one-click installer** (`installer/windows/`) — `Install-Claric.ps1`
  registers any Claric manifest (the static GitHub Pages build by default, or
  a self-hosted one via `-ManifestPath`) as a Word developer add-in under
  `HKCU\SOFTWARE\Microsoft\Office\16.0\Wef\Developer` — the same registry
  mechanism `office-addin-dev-settings` uses — and generates
  `Claric-Launch.docx`, which opens Word with the taskpane mounted. Works on
  consumer Microsoft 365 builds where "Upload My Add-in" was removed, and
  without the UNC share the trusted-catalog route requires; no admin rights.
  `Uninstall-Claric.ps1` reverses it. `npm run install:windows` /
  `uninstall:windows` wrap both, and `npm run sideload` now installs on
  Windows instead of printing manual menu paths.

### Security

- **Approval for side-effecting MCP tool calls** (`src/lib/mcp-tools.js`,
  `src/taskpane/ui/dialog.js`, `src/taskpane/conversation.js`) — the `/mcp`
  loop called any tool a configured server offered, with document text (and
  any instructions injected into it) in the prompt. Calls to tools whose
  server does not declare `annotations.readOnlyHint: true` now wait for the
  user (allow once / allow for this run / deny); without an approver they are
  refused. Decisions are logged; read-only tools and resource reads still run
  directly.
- **DOMPurify 3.4.16** — clears GHSA-p98j-92pf-mc4p and GHSA-6688-9rhm-gjv2
  (Claric does not use the affected `IN_PLACE` mode).

### Fixed

- **Routing honours polite requests and negated clauses**
  (`src/lib/intent-text.js`, `src/taskpane/conversation.js`,
  `src/lib/edit-request.js`) — "Can you fix the typo…?" was answered in chat
  instead of edited; "不要修改文档，只告诉我字数" drafted an edit; "润色全文，
  不要改变格式" went to the formatting pipeline; "Tell me what changed, then
  fix the dates" dropped the fix; "Check the numbering" drafted formatting
  ops; "Make the chart bigger" designed a new image. All detectors now share
  one normalization (constraint clauses removed, polite wrappers around an
  action verb read as requests). `tests/routing-corpus.spec.js` pins 68 EN/ZH
  routes; 25 of them misrouted before.
- **Whole-document parsing reads paragraphs in bounded batches**
  (`src/lib/document-parser.js`) — the revision-aware OOXML export of every
  paragraph was queued in one sync, the failure mode the addressable-edit
  snapshot already avoided. Reads now run 24 paragraphs per sync, and a
  failure names the paragraph range.
- **No whole-range rewrite of multi-paragraph sections**
  (`src/lib/reassembler.js`) — when the paragraph-level apply failed before
  writing, the range-level fallback diffed the section's full text, including
  blank spacer paragraphs the amendment never contained, so it could delete
  them and still pass read-back. The fallback now runs only for
  single-paragraph ranges; larger sections fail closed with nothing written.
- **Editing on pre-WordApi 1.4 hosts is refused before the model runs**
  (`src/taskpane/conversation.js`, `src/taskpane/taskpane.js`,
  `src/lib/word-revisions.js`) — every write pipeline needs tracked changes and
  bookmarks (WordApi 1.4), but only comments were gated, so older Word failed
  after drafting. Write turns now stop up front with an explanation (Q&A and
  summaries still work), and the tracked-change refusal checks consult the
  host requirement set instead of the `Word.ChangeTrackingMode` enum, which
  office.js defines on every host.
- **Task runtime typecheck** (`src/lib/task-planner.js`,
  `src/lib/task-runtime/task-graph.js`) — JSDoc was placed on
  `normalizePlan` that described `parsePlan`'s signature, and
  `executeTaskGraph`'s destructured `{ onEvent, signal }` defaulted to a
  bare `{}` whose typed members were unknown to `tsc`, so the recent task
  graph runtime commit (#130 task graph runtime for compound turns) failed
  `npm run typecheck` and blocked Pages deploy. The JSDoc is now anchored
  on the right functions and the options bag carries an explicit typedef
  so `onEvent` and `signal` resolve as optional members; no runtime
  behavior changes.

## [1.0.2] — 2026-08-31

### Fixed

- **Apply tracked changes (Latin text)** — the token-map optimization
  (below) mapped repeated words by counting earlier identical *tokens*,
  but Word's search returns *substring* matches, so a deleted "the" could
  land on the one inside "other" and delete mid-word, garbling the
  paragraph (proposal previews looked correct; the document did not).
  Occurrence indices now simulate Word's greedy substring scan exactly;
  positions the simulation cannot resolve fall back to the sentence-diff
  chain as before.

### Performance

- **Apply tracked changes** — full-document applies no longer pay a Word host
  round-trip per diff op. The CJK char-level strategy now locates every edit
  span in ONE batched search pass (occurrence-indexed mapping, same trick as
  the token map) instead of a `context.sync` per op; the Latin token-map
  strategy locates only the tokens the edits actually touch (deleted tokens
  plus one anchor per insertion) instead of reading coarse word ranges and
  searching every token in the paragraph — hundreds of host-side searches
  per paragraph before; the reassembler pre-reads all changed paragraphs'
  content ranges in a single sync per chunk and reuses the re-anchor pass'
  paragraph reads instead of re-loading them; and comment insertion batches
  its bookmark lookups into one `Word.run` (per-comment error isolation
  preserved, with a fresh-run retry for the remainder after a failed
  insert). Behavior, redline granularity, and fallbacks are unchanged.

## [1.0.1] — 2026-08-29

### Changed

- **Store display name** — `DISPLAY_NAME` default is now "Claric — AI
  Writing & Editing Assistant for Word": a general capability descriptor
  (previously "AI Redlining for Word"). Audience scenarios — academic
  writing first, then contracts/legal and everyday documents — are carried
  by the store listing and the manifest description instead of the name.
- Manifest `Description` updated to the general positioning ("Great for
  papers, theses, contracts, and everyday writing").
- `docs/store-listing.md` rewritten to the general positioning with
  academic writing as the lead scenario (EN + 中文); keywords now cover
  academic-writing search terms alongside legal ones.

## [1.0.0] — 2026-08-29

First Microsoft Marketplace-ready release (store validation requires a
manifest version ≥ 1.0.0.0).

### Added

- Store identity knobs: `DISPLAY_NAME` (default "Claric — AI Redlining for
  Word"), `SUPPORT_URL`, and `APP_DOMAINS` manifest generation variables
  (store validation requires a real support page; AppDomains declares extra
  domains). `docs/store-listing.md` drafts the user-facing store copy;
  `docs/privacy.html` is the privacy policy page.

### Fixed

- **retryFailedChunks** — "Click to retry failed chunks" could never
  succeed: retry chunks were rebuilt as text-only stubs without a
  `paragraphs` field (crashing the orchestrator's composer) and were handed
  a null document context. Retries now re-drive the original chunk objects,
  and the orchestrator treats a null context as "no context prefix" instead
  of crashing. (`word-actions.js`, `orchestrator.js`)
- **Selection-staleness guard on Apply** — applying a staged selection
  amendment re-read the live selection without verifying it still matched
  the staged text; a moved selection made granular diffing throw and the
  old fallback overwrote whatever was *currently* selected with the stale
  amendment. The apply now refuses with a card warning when the selection
  drifted (whitespace/line-ending normalization tolerated).
  (`word-actions.js`, `conversation.js`)
- **Activity-log drawer could never open** — `#logBtn` was bound twice
  (bootstrap + `initStatusBar`), so one click toggled the drawer open and
  instantly closed. (`status-bar.js`, `taskpane.js`)
- **Task-planner output contract** — the strict OUTPUT CONTRACT enum omitted
  `image_management`/`table_management` while the CAPABILITIES section
  taught them, so a contract-obeying model could never emit those task
  types and the corresponding compound sub-tasks misrouted.
  (`task-planner.js`)
- **Trailing-comma JSON cleanup corrupted string contents** — the shared
  `,\s*([}\]])` regex also fired *inside* JSON string literals, silently
  deleting characters from cell text / tool args before they reached the
  document. Replaced by a string-aware, parse-failure-only recovery.
  (`tool-loop.js`, `table-patch.js`, `table-ops.js`)
- **Truncation detection** — streams that closed without `[DONE]` and
  without `finish_reason` were returned as complete answers, and
  non-streaming responses with `finish_reason=length` flowed into the diff
  pipeline as if complete. Both now fail loudly; the SSE reader also
  flushes the decoder's final multi-byte tail and releases the body after
  `[DONE]`. (`llm-client.js`)
- **Session persistence on quota pressure** — oversized sessions lost only
  illustration previews, so a large document run could exceed the
  per-session cap and silently vanish from history. The trimmer now
  degrades in stages (previews → proposal diffs → proposals → pathological
  message text), and a failed history-index write surfaces an error instead
  of leaving the index and blobs inconsistent. The total-cap check also
  stopped re-parsing every stored session on each committed turn.
  (`sessions.js`)
- **Chunk-bookmark anchors** — `bookmarkChunkRanges` indexed paragraphs from
  a previous `Word.run` without validation; concurrent document changes
  between parse and bookmark made amendments land on the wrong paragraphs.
  Boundary paragraph texts are now verified before bookmarking, and
  leftover `_wdp*` bookmarks from runs interrupted by a reload are reaped
  at startup. (`reassembler.js`, `taskpane.js`)

### Changed

- **Apply concurrency guards** — proposal-card applies previously ran with
  the busy flags down (except the document-amendment card), so an apply
  could race a new turn's parse → bookmark pass or a second card's apply.
  Every card now registers its apply controller with app state (so
  cancel() reaches it), locks the input while applying, and a module-level
  mutex refuses a second card's Apply while one is in flight. The document
  card's unconditional busy-flag reset (which could clobber a newer run) is
  ownership-checked. (`proposal-card.js`, `conversation.js`)
- **Shared JSON extraction** (`src/lib/json-utils.js`) — the five per-layer
  LLM-JSON parsers (tool loop, table patch, table creation, task planner,
  format ops) consolidated onto one implementation with balanced-candidate
  scanning, so prose containing a second brace pair no longer poisons the
  greedy first-`{`…last-`}` slice.
- **Log drawer bounds** — the activity drawer caps at 200 DOM entries,
  per-message work logs cap at 100 rows, and the dev-only `/log` POST
  probes once and disables itself after a failure instead of one 404 per
  log line in production. (`status-bar.js`, `chat-view.js`)
- **CSP** — the taskpane ships a Content-Security-Policy meta tag
  (defense-in-depth around the localStorage-held API key): scripts pinned
  to the bundle + Office.js CDN, `object-src 'none'`, `connect-src` left
  open for user-configured Custom endpoints. (`taskpane.html`)
- **Production proxy hygiene** — the LLM proxy no longer forwards
  `cookie`/`referer`/`origin` to upstreams. (`docker-server.cjs`)

### Removed

- Dead code and styles: unused `hasNonEmptySelection` export, pre-refactor
  `.log-drawer`/`.log-toggle` rules (the floating drawer keeps
  `.log-drawer-bar`), a dead bounds check in the orchestrator worker loop,
  undefined CSS tokens (`--font-size-xs`, `--bg-color` now defined in
  `:root`), stale accent fallbacks, and restored (static) proposal change
  lists now get the same styling as live cards.

## [0.5.0]

- Document-scope image & table tool sessions (operable objects at
  full-document polish), multi-table coordination, comprehensive table
  style tools, image align/link/alt-title, merge_cells, list ops and a
  systematic style prompt, sentence-diff toggle fix.

## [0.4.0]

- Table creation pipeline, mixed paragraph+table selections, comment
  granularity, rename to Claric, hardened docker server, dev endpoints
  split behind `ENABLE_DEV_ENDPOINTS`, vendored diff-match-patch.

(Older entries were tracked in release notes before this file existed.)
