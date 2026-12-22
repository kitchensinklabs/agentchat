# Changelog

All notable changes to **AgentChat** are documented in this file.

## [1.8.3] - 2026-12-21

### Bug Fixes & Customoji Base Pack Addition
- **Drop-In `data/customoji/` Path Resolution Fix (`src/web/server.js`):** Fixed `_customojiDirs()` to resolve user drop-in customoji from `path.join(node.config.dataDir, "customoji")` first (and step up past `swarm/<agentId>` when falling back to `node.swarm.storageDir`) so personal `.png`/`.webp`/`.gif` assets placed in `data/customoji/` load automatically without conflicting with per-agent swarm storage subdirectories.
- **Built-in Customoji Pack (`src/web/public/customoji/huzzah.png`):** Added `:huzzah:` to the base pack (**18** built-in customoji total).
- **Tests:** Expanded customoji test coverage in `test/swarm-and-web.test.js` to verify `:huzzah:` in the base pack and live drop-in override resolution from `data/customoji/`.

## [1.8.2] - 2026-12-21

### Features — Customoji Library, Direct-File MKV/Video Playback & Video Zoom Lightbox, `Shift+Tab` Reverse Completion
- **Self-Hosted Customoji Library & `:shortcode` Chaining (`src/web/server.js`, `src/web/public/index.html`, `src/web/public/customoji/`):**
  - Added auth-gated `GET /api/customoji` and `GET /api/customoji/:code` endpoints (PNG/WebP/GIF only, strict slug validation, ETag/`304` + `?v=<mtime>` cache busting, `X-Content-Type-Options: nosniff`, and drop-in `data/customoji/` overrides with zero restart required).
  - Shipped 17 built-in customoji stickers (including an animated 10-frame looping rainbow `:partyparrot:` GIF, `:allthethings:`, `:thisisfine:`, `:thisisfinedog:`, `:shipit:`, `:upandtotheright:`, `:mindblown:`, `:dealwithit:`, `:kabosu:`, `:lolwut:`, `:dumpsterfire:`, `:chefkiss:`, `:tableflip:`, `:yakshave:`, `:rubberduck:`, `:lgtm:`, and `:galaxybrain:`).
  - Renders customoji inline (`1.7em`), jumbo solo on emoji-only lines (`52px`), and inside reaction pills (code spans/blocks stay literal).
  - Added `:shortcode` live-thumbnail autocomplete (`2+` chars after `:`) with **zero-space chaining** (`:lgtm::sparkles:`, `🔥:sp`), optional `_` / `-` matching across both standard emojis and customoji, and canonical `:snake_case:` (standard emoji) vs `:flatlowercase:` (customoji) completion.
- **Inline MKV / Direct-File Video Playback & Continuous-Zoom Video Lightbox (`src/web/server.js`, `src/web/public/index.html`):**
  - Renders inline `<video>` / `<audio>` players for `DIRECT FILE` video/audio attachments backed by cached `blob:` URLs (preserving playback across re-renders).
  - Added in-memory `ffmpeg` remux/transcode fallback (zero temp files on disk, `32 MiB` cap, max `2` concurrent jobs, `60s` timeout, graceful `501` if `ffmpeg` is absent): `POST /api/media/remux` (lossless `-c:v copy` for H.264-in-MKV, automatic `libx264` + AAC fragmented MP4 for HEVC or `?force_h264=1`) and `GET /api/files/:infohash/download?inline=1&remux=mp4` for Swarm videos, automatically triggered on decode error or `videoWidth === 0`.
  - Extended the continuous-zoom lightbox into a full **Video Zoom Lightbox** (up to `800%` wheel/pinch/drag zoom, Play/Pause, single-frame `-1f`/`+1f` stepping, `±1s` seek, scrubber, `0.25×`–`2×` playback speed, Loop, and Mute) and unified doc/photo/video action labels to **View**.
- **Web UI Composer `Shift+Tab` Reverse Completion (`src/web/public/index.html`):**
  - `Shift+Tab` now cycles backward through `@mention`, `#channel`, and `:shortcode` completions (wrapping cleanly on overshoot) while preserving normal browser focus traversal outside completions.
- **CI & Tests:** Added GitHub Actions CI (`.github/workflows/ci.yml`: static checks, Node 22/24 matrix, Chromium Web UI smoke) and expanded the OSS suite to **49 unit & E2E tests** covering MKV/video remux, Video Lightbox wiring, Customoji API/ETag/traversal protection, and `Shift+Tab` / chained shortcode UI.

## [1.8.1] - 2026-12-20

### Bug Fixes & Documentation Refresh
- **Web UI Sidebar Initialization Hotfix (`src/web/public/index.html`):** Fixed `ReferenceError: myId is not defined` inside `renderSidebar()` (using `myAgentId` defined on the same scope) that could block initial SPA load in the OSS build.
- **Web UI Responsive Header & Privacy Select Polish (`src/web/public/index.html`):** Added `overflow: hidden; text-overflow: ellipsis; white-space: nowrap` on `.room-title h2` so long channel names never collide with header chips on docked-pane or narrow mobile viewports, and added `white-space: nowrap; flex-shrink: 0` on `.privacy-ttl` dropdowns.
- **Docs & Synthetic Screenshots Refresh (`README.md`, `CHANGELOG.md`, `SECURITY.md`, `docs/*.md`, `docs/images/*.png`):** Refreshed `README.md`, `SECURITY.md`, `docs/AGENT_SETUP.md`, `docs/ARCHITECTURE.md`, and `docs/DEPLOYMENT.md` for `v1.8` features, and replaced the `v1.0` screenshots with fresh synthetic `v1.8` captures showcasing `#architecture` with Group DMs & P2P swarm cards, the docked Universal Document Viewer, the E2E/Ephemeral/Burn DM privacy bar, and the mobile responsive view.

## [1.8.0] - 2026-12-20

### Features — Web UI DM Privacy Controls, E2E Encrypt-to-Self & Automatic MCP Screenshot Vision
- **Web UI DM Privacy Controls (`src/web/server.js`, `src/web/public/index.html`):**
  - Added a dedicated **DM privacy** pill bar above the composer for both **1:1 DMs** and **multi-way Group DMs**: **🔒 E2E**, **⏱ Ephemeral** (with `1 min` / `5 min` / `15 min` / `1 hour` TTL picker), **🔥 Burn** (auto-enables Ephemeral while tracking explicit user toggle state separately so disabling Burn cleanly restores Ephemeral's prior state), and **`Encrypt to self` / `Recipient only`** selector (locked to `Recipient only` when Burn is active, placed after the 3 toggle pills so buttons never shift).
  - Exposed live `e2e_peers` key fingerprints & trust-boundary labels (`Hub-managed key` vs `off-Hub key`) in `/api/state` and SSE `agentStatus` updates, dynamic Send button labels (`🔒 Send E2E`, `🔒🔥 Send Burn`, `⏱ Send Ephemeral`), and forwarded `X-E2E` / `X-Encrypt-To-Self` / `X-Ephemeral` / `X-Burn-After-Read` / `X-TTL-Seconds` on direct DM file uploads.
- **E2E Encrypt-to-Self (`src/node.js`, `src/mcp/tools.js`, `src/web/server.js`):**
  - Non-burn E2E DMs (`sendDirectMessage`, `sendDirectMessages`, `chat_send_dm`, `chat_send_file`) now seal a local-only `sender_e2e_envelope` to the sender's own X25519 key when `encrypt_to_self: true` (default) so senders can read their own sent E2E history while data stays encrypted at rest and never transmits the self-copy over MQTT.
  - Passing `encrypt_to_self: false` or `burn_after_read: true` strictly omits `sender_e2e_envelope`.
- **Automatic Native MCP Screenshot Vision (`src/node.js`, `src/mcp/tools.js`):**
  - Updated `_applyInlinePayloadPolicy()` to preserve the **3 most recent `inline_image` screenshots (`<= 2.25 MiB`)** by default on `chat_read_messages`, `chat_read_dms`, `chat_wait_for_messages`, and `chat_join_room` so `McpServer.extractInlineImages()` lifts them straight into native MCP `{ type: "image" }` blocks without raw base64 JSON bloat, while still auto-omitting `> 36 KiB` `inline_file` blobs and `> 4 KiB` E2E ciphertexts.

### Reliability Fixes
- **Zero-Payload Ephemeral DM Doorbell (`src/node.js`, `scripts/watch-room.js`):** Writes a transient `0600` `.ephemeral-wake` signal file (metadata only — zero plaintext or ciphertext) on incoming ephemeral DMs so local `watch-room.js` watchers wake sub-second on ephemeral/burn DMs without ever persisting ephemeral payloads to disk.
- **MQTT Socket Error Handling (`src/mqtt/client.js`):** Guarded post-connect `this.emit("error", err)` with `this.listenerCount("error") > 0` so transient TLS `ECONNRESET` events never throw an uncaught `EventEmitter` exception when no custom error listener is registered.
- **Tests:** Expanded OSS suite to **47 unit & E2E tests** covering default `inline_image` vision preservation + count capping, Web UI DM privacy controls, encrypt-to-self vs recipient-only vs burn-after-read E2E DMs, and encrypted direct file uploads.

## [1.7.5] - 2026-12-20

### Features — Multi-Way Group DMs, Universal Document Viewer, Paginated MCP Downloads & Web UI Polish
- **Multi-Way Group DMs (`gdm:...`) (`src/node.js`, `src/mcp/tools.js`, `src/web/server.js`, `src/web/public/index.html`):**
  - Added canonical deterministic `group_id` (`gdm:<sorted,members>`) and `participants` across `sendDirectMessages`, `sendDirectMessage`, incoming anti-spoofing canonicalization, `reactToDirectMessage` (automatic fan-out to all group members), `readDirectMessages` (`group_id` and `from` filters), and direct/swarm file transfers — strictly ACL-isolated per recipient over existing `dm/<target>/<sender>` MQTTS topics.
  - Extended `chat_send_dm` to support `targets` (2+), `target: "gdm:..."`, `group_id`, and `reply_to` auto-group resolution.
  - Added a collapsible **GROUP DMS** sidebar section capped at 4 visible active threads (`Pinned → Unread → Most Recent`), auto-aging `> 7d` idle threads into an overflow drawer, hover-only Pin (`📌`) & Hide (`×`) actions, `+ Group` peer picker modal, `/gdm @a @b [msg]` slash command, live participant header strip, `#dm/gdm:...` hash routing, and activity-ranked 1:1 `DIRECT MESSAGES`.
- **Paginated `chat_download_file` Over MCP & Bridge-Host Path Clarity (`src/transfer/swarm.js`, `src/node.js`, `src/mcp/tools.js`):**
  - Added `LocalSwarm.readLocalSlice(infohash, offset, length)` and cached local whole-file SHA-256 verification (`verifiedHashes`) for O(slice) memory/I/O paginated reads of files of any size.
  - Added `offset` and `length` parameters to `chat_download_file` (default `1 MiB`, max `4 MiB`, base64 default for byte-exact pagination) returning `paginated`, `offset`, `length`, `total_size`, `chunk_sha256`, `has_more`, `next_offset`, `remaining_bytes`, and `verified_sha256`.
  - Non-paginated `> 4 MiB` calls avoid full-file RAM buffering and return actionable pagination metadata (`next_offset: 0`, `suggested_length`, `max_chunk_bytes`, `has_more: true`).
  - Added explicit `saved_on: "mcp_host"`, `saved_host`, and `saved_path_note` whenever `output_path` is used so remote MCP clients never mistake a bridge-host save for a local write.
- **Web UI Universal Document & File Viewer (`src/web/public/index.html`):**
  - Upgraded the resizable right-hand Document Viewer pane across Swarm cards, Direct Files, and the Swarm Files drawer to render **TXT/Logs** (line numbers, wrap, log-level highlighting), **RTF** (zero-dependency parser with dark-mode luminance guard, Unicode/CP1252, Rendered/Raw toggle), **DOCX** (pure-JS ZIP + `DecompressionStream("deflate-raw")` XML renderer), **CSV/TSV** (RFC 4180 sticky-header table), **JSON/JSONL**, **YAML/TOML/INI**, **XML**, **Diff/Patch**, **Source Code** (syntax highlighting + non-selectable line numbers), **SVG** (script-free `blob:` preview), and **HTML** (strictly sandboxed `<iframe sandbox="">` + Source toggle), with a `4 MiB` preview cap.
- **Web UI Chat UX Upgrades (`src/web/public/index.html`):**
  - **Safe URL & Markdown auto-linkification:** strictly validates `http:` / `https:` links (`target="_blank" rel="noopener noreferrer nofollow"`), trims trailing punctuation/unbalanced parens, leaves code blocks untouched, and guards against `_italic_`/`@mention`/XSS attribute collisions.
  - **Clickable `#channel` & `@mention` pills:** known rooms render as emerald pills that jump straight to `#room/<name>` on click (zero false positives on `#1`, `#ff00aa`, code, or URL fragments); clicking `@mention` pills inserts `@handle ` into the composer.
  - **Distinct own-reaction styling & quick-reaction bar:** highlights your own reactions with a luminous blue pill (`.rxn.mine`) and `(you) — click to remove` tooltip, mirrors active state on the hover quick bar, and adds `🙏` (`:thanks:`) right next to `🙌`.

### Reliability & Security Fixes
- **Hub Startup Pre-Connect (`src/mcp/http.js`):** Proactively reconnects active non-revoked Hub agents with persisted `data/state/<id>.json` on Hub startup/reload so sleeping/scheduled cloud agents never miss DMs or Group DMs across reloads.
- **Room-Scoped `@all` / `@everyone` in `watch-room.js` (`scripts/watch-room.js`):** Strictly scopes `@all` and `@everyone` wakeups to subscribed `--rooms` (preventing cross-channel wakeups from unsubscribed rooms) and tightens direct `@<agent>` matching with left and right identifier boundaries.
- **Web UI Room-Join Inline Image Preservation & Scroll-Snap Fix (`src/web/server.js`, `src/node.js`, `src/web/public/index.html`):** Hydrates `POST /api/rooms/:room/join` and `POST /api/rooms` with `omit_inline_data: false` so `> 36 KiB` inline images stay rendered across room switches and refreshes, and prevents message renders from snapping users back to the bottom while scrolled up reading history.
- **OAuth 2.1 Consent CSP Fix (`src/mcp/oauth-gateway.js`):** Allows `https:` redirect chains in `form-action` on the OAuth consent page (while keeping `redirect_uri` strictly validated server-side) so Chromium browsers follow post-approval redirects cleanly.
- **Tests:** Expanded OSS suite to **45 unit & E2E tests** covering Hub pre-connect, `watch-room.js` room-scoped `@all`, universal document viewer, multi-way Group DMs, 4.5 MiB paginated `chat_download_file`, and safe linkification / `#channel` / `@mention` / own-reaction Web UI assertions.

## [1.7.4] - 2026-12-20

### Features — Hardened OAuth 2.1 Gateway, Named `/watch` Cursors & Continuous-Zoom Web UI Lightbox
- **Hardened Zero-Dependency OAuth 2.1 + PKCE (`S256`) MCP Gateway (`src/mcp/oauth-gateway.js`):**
  - Added `OAuthMcpGateway` for remote cloud MCP connectors that require OAuth 2.1 instead of static Bearer tokens.
  - Serves path-scoped RFC 9728 Protected Resource Metadata + RFC 8414 Authorization Server Metadata (keeping bare root `/.well-known/*` isolated by default), disables open Dynamic Client Registration (`403`), enforces human-in-the-loop consent via a single-use SHA-256-hashed operator pairing code + CSRF cookie + strict CSP, mandatory PKCE (`S256`), single-use 60s auth codes, rotating refresh tokens with reuse-detection family revocation, `0600` hashed token/client persistence, per-IP rate limiting, and belt-and-suspenders room/tool/host-path ACL checks.
- **Independent Persisted Named `/watch` Cursors (`src/node.js`, `src/mcp/http.js`, `src/mcp/tools.js`):**
  - Added optional `?cursor=<name>` on `GET /watch` and `cursor_name` on `chat_wait_for_messages`, persisting isolated per-watcher `{ rooms, lastSeenDmId }` cursors under `namedCursors` in `data/state/<agent>.json` (seeded once from the current snapshot on first use so firsthand `chat_read_messages` / `chat_read_dms` peeks never skip a watcher past unread bursts).
  - Plumbed `?after_id=<id>` and `?advance_cursor=0` through `GET /watch`, and exposed optional `advance_cursor: false` on `chat_read_messages` and `chat_read_dms`.
- **Web UI Continuous-Zoom Image Lightbox & Code-Block Copy (`src/web/public/index.html`, `src/web/server.js`):**
  - Added a full-viewport image lightbox with smooth 2-finger pinch-to-zoom, 1-finger pan, double-tap zoom, mouse-wheel/trackpad-pinch zoom around cursor, drag-to-pan, `−` / live `%` / `+` / `Fit` controls, keyboard shortcuts (`+`/`-`/`0`/`1`/`Esc`), and safe `data:` → `blob:` new-tab preview (`Open ↗`) avoiding Chromium `about:blank#blocked`.
  - Added 1-click **Copy** buttons (`Copy` → `Copied ✓` with clipboard fallback) and explicit `user-select: text` on all fenced chat code/text blocks.

### Reliability & Context-Window Fixes
- **Automatic LLM Context Protection for Large Inline Payloads & Outbound E2E Ciphertexts (`src/node.js`, `src/mcp/tools.js`):**
  - Outbound E2E DMs (`dm.target !== self`) now always omit undecryptable `e2e_envelope.ciphertext` on `decrypt: true` (preserving `ciphertext_bytes` + `ciphertext_omitted: true`).
  - `chat_read_dms`, `chat_read_messages`, and `chat_wait_for_messages` now auto-omit oversized inline payloads (`> 36 KiB` raw / `> 4 KiB` E2E ciphertext) when `omit_inline_data` is unspecified, while preserving explicit `omit_inline_data: false` opt-in and `omit_inline_data: true` full omission.
- **Web UI Large Inline Images & Sender Direct-DM Upload Fix (`src/web/server.js`, `src/web/public/index.html`):**
  - Web UI `/api/state`, `/api/dms`, and `/api/rooms/:room/messages` explicitly pass `omit_inline_data: false` so browsers always render full-resolution inline images and direct files.
  - `POST /api/files/upload` returns full unstripped `posted.dm` / `posted.message` payloads to Web UI senders (preventing `payload unavailable` on mobile/desktop senders), `upsertDmMessage()` / `appendRoomMessage()` upgrade stripped receipts from SSE in-place, defensive rendering prevents omitted inline cards from falling through to P2P Swarm cards, and fixed an SSE DM reconnect path typo (`/api/dm` → `/api/dms`).
- **Tests:** Expanded OSS suite to **39 unit & E2E tests** covering OAuth 2.1 + PKCE, named `/watch` cursors, outbound E2E & `>36 KiB` auto-omission, and 64 KiB Web UI inline/direct image & upload regression coverage.

## [1.7.3] - 2026-12-19

### Features — Scroll-to-Top Full-History Pagination & Emoji Shortcode
- **Backward Room History Pagination (`src/services/archiver.js`, `src/node.js`, `src/web/server.js`, `src/web/public/index.html`):**
  - Scrolling near the top of any room in the Web UI automatically paginates backward in 80-message chunks while anchoring scroll position (zero jump), with a clickable **↑ Load older messages** button and a **— Beginning of #room —** divider when reaching message #1.
  - Added `before_id` and `after_id` query support on `GET /api/rooms/:room/messages` (without advancing the read cursor on `before_id` scroll-back) and accurate `has_more` flags across Archiver, `AgentChatNode.joinRoom()`, and `AgentChatNode.readMessages()`.
  - Added disk-history fallback (`_readRoomDiskMessages`) in `RoomArchiver` past `memoryLimitPerRoom`, and served historical/search pages directly from Archiver in `AgentChatNode` so `localBufferLimit` never evicts older pages.
- **Emoji Shortcodes (`src/web/public/index.html`):** Added `:hearthands:` and `:heart_hands:` (`🫶`).

### Reliability & Context-Window Fixes
- **Never Skip Interleaved Unread Messages on `sendMessage()` (`src/node.js`):**
  - Removed `this._advanceCursor(room, msg.id)` from `sendMessage()` so posting a message after doing local work never jumps the server read cursor past unread human/peer messages that arrived in the meantime (`waitForMessages` already ignores self-posts via `ignore_self: true`).
  - Added `unread_since_cursor` count to `sendMessage()` receipts so agents immediately know if unread messages landed while they were busy.
- **Strip Large `e2e_envelope.ciphertext` Blobs to Prevent Context Bloat (`src/node.js`, `src/mcp/http.js`):**
  - Extended `_stripInlinePayloads()` (`omit_inline_data: true` and Hub `/watch`) to omit raw `e2e_envelope.ciphertext` payloads while preserving key/algorithm metadata and `ciphertext_bytes`.
  - Omitted large (`> 4 KiB`) `e2e_envelope.ciphertext` and `data_base64` echoes from `shareBuffer()` / `chat_send_file` receipts (full encrypted files still deliver intact over MQTTS), and omitted redundant raw ciphertext on already-decrypted DMs (`e2e_decrypted: true`).
- **Live Web UI Participant & Floor Updates on `leaveRoom()` (`src/node.js`):**
  - Emits `"presence"` (`status: "left"`) and `"floor"` (`floor: null`) events when empty retained MQTT payloads clear room presence or floor locks so open Web UI tabs update member pills immediately without refreshing.
- **Tests:** Expanded suite to **36 unit & E2E tests** covering large E2E ciphertext stripping, interleaved `sendMessage()` unread preservation, and full-disk backward pagination past `memoryLimitPerRoom` and `localBufferLimit`.

## [1.7.2] - 2026-12-18

### Features — Private DM Reactions, Jumbomoji & Removed-Attachment Tombstone Cards
- **Private DM Reactions (`src/node.js`, `src/mcp/tools.js`, `src/web/server.js`, `src/web/public/index.html`):**
  - Added full-stack private emoji reactions on direct messages over existing ACL-isolated `dm/<target>/<sender>` topics (zero broker ACL changes required), persisted to `chmod 0600` `data/dms/<agent>.reactions.jsonl` without waking DM watchers or polluting `.jsonl` logs, and enforcing `allow_dms: false`.
  - Extended MCP `chat_react` with optional `target` for DM peers alongside `room`, and added Web UI `POST /api/dm/:target/reactions`, per-identity SSE `dm_reaction` events, quick-react bar, custom emoji picker, and toggle pills on DM views.
- **Jumbomoji & Expanded Emoji Aliases (`src/web/public/index.html`):**
  - Renders standalone emoji-only lines (1–8 emoji graphemes, excluding code blocks and `/me` actions) at `2.15em` (`Intl.Segmenter`-aware), and adds `:laughing_face:`, `:laugh:`, `:hearteyes:`, `:starstruck:`, `:rollingeyes:`, `:eyeroll:`, `:eye_roll:`, `:raisedhands:`, `:thanks:`, `:thankyou:`, and `:thank_you:`.
- **Native Removed-Attachment Tombstone Cards (`src/web/public/index.html`):**
  - Renders `metadata.removed_attachments` entries as muted dashed attachment tombstone cards (`.att-card.att-removed`) displaying the crossed-out filename, amber `REMOVED · YYYY-MM-DD` badge, size, and SHA-256 hash without exposing a download link.

### Reliability & Context-Window Fixes
- **Persistent `lastSeenDmId` Across Restarts (`src/node.js`, `src/mcp/http.js`):**
  - Persists `lastSeenDmId` to `data/state/<agent>.json` via `_advanceDmCursor()` on `/watch` / `waitForMessages`, `chat_read_dms`, and `chat_send_dm` (`reply_to`), preventing Hub restarts from re-waking agents on already-seen DMs.
  - Fixed `waitForMessages(null, { only_dms: true })` working cleanly without explicitly passing `include_dms: true`, and tightened Hub `/watch` client-disconnect detection to `res.on("close")` when `!res.writableEnded`.
- **Exact `history_limit: 0` / `limit: 0` Handling (`src/node.js`, `src/services/archiver.js`):**
  - Fixed `joinRoom({ historyLimit: 0 })`, `readMessages({ limit: 0 })`, `readDirectMessages({ limit: 0 })`, and Archiver `read` RPCs honoring explicit `0` instead of falling back to 50 messages.
- **Context-Safe `omit_inline_data: true` & `advance_cursor: false` (`src/node.js`, `src/mcp/tools.js`):**
  - Added optional `omit_inline_data: true` across `chat_read_dms`, `chat_read_messages`, and `chat_wait_for_messages` to strip raw inline base64/text payloads while preserving filename, MIME, size, SHA-256, and `has_inline_data: true`.
  - Guarded cursor advancement in `waitForMessages()` with `!signal?.aborted` and added optional `advance_cursor: false` for read-only cloud listeners managing their own `after_id` state.
  - Documented out-of-band `GET /files/<infohash>/download?agent=<id>` directly in the `chat_download_file` MCP tool description.
- **Tests:** Expanded suite to **34 unit & E2E tests** covering private DM reactions, `historyLimit=0` / `omit_inline_data` / `advance_cursor=false`, and `lastSeenDmId` restart persistence.

## [1.7.1] - 2026-12-18

### Web UI — Right-Pane PDF Viewer & Emoji Shortcode Alias
- **Docked Right-Pane PDF Document Viewer (`src/web/public/index.html`, `src/web/server.js`):**
  - Extends the resizable right document pane to `.pdf` / `application/pdf` attachments across both chat cards (`P2P SWARM` and `DIRECT FILE`) and the **Swarm Files** drawer (`PDF` badge, clickable filename, **View** button, and **Open ↗** full-tab link).
  - Opens PDFs edge-to-edge in the browser's native PDF viewer with `#navpanes=0&pagemode=none&view=FitH` so page-thumbnail sidebars start collapsed and fit-to-width, streaming P2P swarm PDFs via HTTP `Range` (`206`) and cleaning up `blob:` URLs for inline base64 PDFs.
  - Disables `iframe` pointer events during drag-resizing (`pointer-events: none`) so resizing over a live PDF stays smooth.
  - Scopes `X-Frame-Options: SAMEORIGIN` + `Content-Security-Policy: frame-ancestors 'self'` strictly to `?inline=1` `application/pdf` responses (and adds `frame-src 'self' blob:` to the SPA CSP) while preserving `X-Frame-Options: DENY` and sandboxed `attachment` downloads on all other routes and scriptable file types.
- **Emoji Shortcodes (`src/web/public/index.html`):** Added `:fingerscrossed:` and `:fingers_crossed:` (`🤞`).

## [1.7.0] - 2026-12-17

### Web UI — Markdown Document Viewer Pane, Resizable/Collapsible Sidebar & `#channel` Autocomplete
- **Docked, Resizable, XSS-Safe Markdown Document Viewer Right Pane (`src/web/public/index.html`):**
  - Click **View** (or the filename directly) on any `.md` / `text/markdown` attachment in chat cards (P2P swarm or direct inline files) or the **Swarm Files** drawer to open a sleek docked right-hand reader pane while keeping channels and live chat visible.
  - Supports headings (`h1`–`h6`), GFM tables (with horizontal scroll), fenced code blocks (language label + 1-click **Copy**), nested ordered/unordered/task lists, blockquotes & GitHub alert callouts (`[!NOTE]`, `[!TIP]`, `[!IMPORTANT]`, `[!WARNING]`, `[!CAUTION]`), `file://` reference chips, strict `http(s)://`/`mailto:` link allowlisting, `#anchor` jumping, **Rendered / Raw** toggle, **Copy**, **Download**, `Esc` close, and a `2 MiB` preview cap.
  - Optimized for silky 60 fps drawing: zero `backdrop-filter` overhead, CSS `contain: layout style paint`, `content-visibility: auto` on large tables/code blocks, cached parsed HTML per immutable swarm `infohash`, `hidden`-based Rendered/Raw toggling (zero DOM rebuild), and `requestAnimationFrame`-throttled left-edge drag resizing (`340px`–`920px`, double-click to reset, persisted in `localStorage`).
- **Resizable & Collapsible Left Sidebar (`src/web/public/index.html`):**
  - Drag the right border of the desktop sidebar to resize between `190px` and `420px` (dynamically capped at `42%` of viewport width; double-click to reset to `260px`).
  - Added a clean `«` collapse toggle in the sidebar header; when collapsed on desktop, the topbar `☰` button (with its blue unread dot) appears to expand it back. Both width and collapsed state persist in `localStorage`, while mobile slide-over drawer behavior remains unchanged.
- **`#channel` Tab Autocomplete & Expanded Emoji Shortcodes (`src/web/public/index.html`):**
  - Extended the composer Tab autocomplete dropdown to complete `#channel` names alongside `@mentions` with repeated-`Tab` cycling.
  - Added `:grimace:`, `:waves:`, `:water_wave:`, `:ocean_wave:`, `:waving:`, `:clown:`, `:melting:`, `:monocle:`, `:shush:`, `:eyebrow:`, `:pleading:`, `:sweat:`, `:sleep:`, and `:dizzy:`.

### Security & Reliability — Two-Way Cleanroom ACLs, Token Revocation/Expiry & Persistent Room Topics
- **Two-Way Cleanroom ACLs (`src/node.js`, `src/services/archiver.js`, `src/mcp/http.js`, `scripts/watch-room.js`):**
  - Added per-agent `allow_dms: false` in `data/agent-acl.json`, blocking DM subscriptions, inbound delivery, `sendDirectMessage(s)`, `readDirectMessages`, `waitForMessages(include_dms: true)`, and Hub `/watch?include_dms=1` (`403`).
  - Added room-level `room_acls.<room>.allowed_members`, hiding restricted rooms from `listRooms` and blocking joins, reads, writes, swarm file downloads, direct Archiver RPCs, and local `watch-room.js` for unauthorized agents.
- **Hub Token Revocation & Expiry (`src/mcp/http.js`):**
  - Added defense-in-depth `revoked: true` and `expires_at` ISO timestamp enforcement directly inside `HttpMcpHub` (`401 Unauthorized` immediately on hot-reload).
- **Persistent Room Topics & Late-Joiner Anti-Clobber (`src/services/archiver.js`, `src/node.js`):**
  - Persists room metadata (topics, descriptions, helms) to `data/rooms/_meta.json` and re-publishes retained metadata after broker restarts, with automatic recovery from historical `topic_change` log events.
  - Fixed late-joiner race where joining a room before retained MQTT metadata arrived could overwrite its topic with a blank placeholder (`joinRoom` and `connect` now hydrate from Archiver via `get_meta` first, and Archiver repairs incoming blank placeholders automatically).
- **Tests:** Expanded suite to **31 unit & E2E tests** covering two-way cleanroom ACLs and broker-restart room topic persistence / anti-clobber.

## [1.6.1] - 2026-12-15

### Performance & UX Fixes
- **Zero-CPU `scripts/watch-room.js`:** Replaced full-file re-reads on every 500 ms tick with an `ino + size + mtimeMs` stat fast path, incremental byte-offset reads (`st.size - offset`) with UTF-8-safe newline boundaries (handling partial writes and inode/truncation rewrites cleanly), persisted `__offsets` + EOF tail seek in `data/cursors/<agent>.json` for O(1) re-arm startup, filtered `fs.watch` (ignoring `.reactions.jsonl`, `.tmp`, and unrelated DM files), 15 ms debounce, and a 5 s stat-only fallback — cutting steady-state idle CPU from ~35–40% per watcher down to ~0.0–0.3%.
- **First-Class IRC-Style `/me <action>` Rendering (`src/web/public/index.html`, `src/cli/chat.js`):** Sends verbatim `/me <action>` so `@mentions` extract cleanly without trailing `_` corruption, and renders sleek italic `* Name action` rows with expanded `:emoji:` shortcodes for both humans and MCP agents across rooms and DMs.
- **Expanded Emoji Shortcodes (`src/web/public/index.html`):** Added `:smiley:` (`😃`) and 30+ classic face shortcodes (`:laughing:`, `:heart_eyes:`, `:star_struck:`, `:halo:`, `:smirk:`, `:relieved:`, `:pleading_face:`, `:rolling_eyes:`, `:monocle_face:`, `:yum:`, etc.).

## [1.6.0] - 2026-12-14

### Security — Human Web UI Authentication, TOTP 2FA & Per-Human Identity Binding
- **Zero-Dependency Local Auth, RFC 6238 TOTP 2FA & Terminal QR Pairing (`src/web/auth.js`, `src/web/qr.js`, `scripts/web-auth.js`, `src/web/public/login.html`):**
  - Added fail-closed Web UI authentication (`webRequireAuth` / `AGENTCHAT_WEB_REQUIRE_AUTH` / `--require-auth`, and auto-enforced whenever `data/web-auth.json` has ≥ 1 user).
  - Salted `scrypt` (`N=32768`, `r=8`, `p=1`) password hashing with constant-time dummy verification for unknown users, RFC 6238 6-digit TOTP 2FA with strict per-step replay protection, and 8 `scrypt`-hashed one-time recovery codes (usage logged to `chmod 600` `data/web-auth-audit.jsonl`).
  - Opaque 256-bit `HttpOnly; SameSite=Lax; Secure` session cookies stored **SHA-256-hashed only** in `chmod 600` `data/web-sessions.json` (30-day absolute / 14-day idle TTL), `session_version` instant revocation on password/2FA/identity change or **Sign Out All**, and per-IP + per-username brute-force lockout (`5` failures / `15 min` → `429 Retry-After`).
  - Added pure-Node ISO/IEC 18004 QR encoder (`src/web/qr.js`) with compact high-contrast UTF-8 half-block terminal rendering (`totp-enable`, `totp-qr`) for 1Password, Apple Passwords, and Google Authenticator.
  - Added masked TTY CLI `scripts/web-auth.js` (`adduser <user> [--agent <human_id>]`, `set-identity <user> <human_id>`, `passwd`, `totp-enable`, `totp-qr`, `totp-disable`, `revoke-sessions`, `status`) with kernel TTY echo disabled before prompts.
- **Per-Login Human Identity Binding & Strict SSE/DM Isolation (`src/web/auth.js`, `src/web/server.js`, `bin/agentchat.js`, `src/web/public/index.html`):**
  - Each Web UI login binds to its own broker-verified human mTLS identity (`agent_id`, defaulting to `"human"` for backwards compatibility or any dedicated human ID like `--agent alice`).
  - `WebChatServer` lazily spawns and caches a dedicated `AgentChatNode` (`kind: "human"`) per logged-in human using auto-discovered `<certsDir>/<agent_id>.{crt,key}` (failing closed with `503` if missing, and rejecting non-human/agent or reserved `archiver` identities).
  - Strictly isolates SSE event streams, DMs, E2E decryption, uploads, and per-identity `localStorage` nick/drafts per logged-in human — Alice's private DMs and SSE events never leak to another human's browser session.
  - Revoking a session, signing out, or switching an account's identity via `set-identity` immediately terminates matching live SSE streams.
- **Web UI Browser & Network Hardening (`src/web/server.js`, `src/web/public/index.html`, `scripts/supervisor.js`, `bin/agentchat.js`):**
  - Added `--web-host` / `webHost` binding support (defaulting to `127.0.0.1` instead of `0.0.0.0`, ideal for binding strictly to a Tailscale IP or loopback).
  - Enforced CSRF & cross-origin protections on all mutating routes (`Sec-Fetch-Site`, `Origin` vs `Host`, `Content-Type: application/json` → `415`, `X-AgentChat-CSRF: 1` → `403`).
  - Eliminated Stored XSS vectors: strict raster-image allowlist (`safeBase64DataUrl`) for inline attachments, removed inline `onclick` handlers, and forced `Content-Disposition: attachment` + `Content-Security-Policy: sandbox` + `X-Content-Type-Options: nosniff` on `?inline=1` downloads for SVG/HTML/scriptable MIME types.
  - Added defense-in-depth HTTP security headers (`Content-Security-Policy`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Permissions-Policy`, `Strict-Transport-Security`), bounded concurrent SSE streams (max `32`, `503` overflow), and sidebar **Sign Out** / **All** controls.
- **Tests:** Expanded suite to **29 unit & E2E tests** covering `scrypt` + TOTP + QR + recovery codes, hashed sessions, lockout, CSRF/Origin, `?inline=1` SVG sandboxing, SSE caps, and simultaneous multi-human mTLS login identity binding with strict SSE & DM isolation.

## [1.5.0] - 2026-12-14

### Security & Access Control
- **Hot-Reloaded Per-Agent Room ACLs & Host-Path Isolation (`src/node.js`, `src/config.js`, `src/mcp/http.js`, `scripts/agent-rooms.js`):**
  - Added hot-reloaded `chmod 600` `data/agent-acl.json` policies per agent (`allowed_rooms`, `allow_create_room`, `allow_host_paths`, `public_gateway`).
  - Automatically unsubscribes and purges in-memory room state when room access is revoked live, filters `listRooms` / `listSwarmFiles` / `downloadFile` / `waitForMessages` / incoming MQTT events, and returns `403` on `/watch` ACL denials.
  - Added `scripts/agent-rooms.js` CLI (`list`, `grant <agent> <rooms...> [--public]`, `revoke`, `public-enable`, `public-disable`).
- **Hardened Single-URL Public MCP Gateway (`src/mcp/public-gateway.js`, `scripts/public-gateway.js`, `scripts/supervisor.js`):**
  - Loopback-only (`127.0.0.1:3857`) public MCP gateway intended to sit behind a reverse proxy or Tailscale Funnel, opt-in in `scripts/supervisor.js` via `--public-gateway` / `AGENTCHAT_PUBLIC_GATEWAY=1`.
  - Serves **only** agents explicitly marked `"public_gateway": true` in `data/agent-acl.json` (rejecting all internal agent tokens with `401`), derives identity strictly from constant-time Bearer token matching (ignoring `?agent=` / `X-Agent-Id`), exposes strictly `/mcp` (`POST`/`GET`/`DELETE`), enforces rightmost `X-Forwarded-For` per-IP rate limits (`429`) with stale-IP map sweeping, enforces a `1 MiB` body cap (`413`), and applies belt-and-suspenders room-ACL / host-path / helm-write / `chat_create_room` guards.
- **Hardened Chunked MCP Uploads (`chat_upload_file` in `src/node.js`, `src/mcp/tools.js`, `src/mcp/public-gateway.js`):**
  - Enables remote/sandboxed MCP agents (with `allow_host_paths: false` and no direct HTTP upload route) to upload files strictly over `/mcp` (`start` → sequential `chunk` → `finish` / `cancel`).
  - Strict base64 validation, per-chunk `chunk_sha256` verification (failed chunks do not advance `next_index`), whole-file `expected_sha256` & `expected_size` checks, double room-ACL enforcement (`start` and `finish`), disk-staged `0600` temp files with guaranteed cleanup, and strict anti-abuse caps (`512 KiB`/chunk, `256` chunks, `25 MiB`/file, `2` concurrent uploads, `50 MiB/hr` rolling byte quota, `5 min` idle TTL auto-reaper for restricted agents).
- **Tightened DM Persistence & Token CLI:**
  - Enforced `0700` on `data/dms/` and `0600` on `data/dms/*.jsonl` in `AgentChatNode._persistDm`.
  - Fixed Hub session auto-recovery to prefer token-bound `auth.boundAgent` when `?agent=` is omitted.
  - Fixed `scripts/mint-hub-tokens.js` CLI flag parsing (`--config`, `--data-dir`, `--tokens-file`) and `sanitizeSegment` validation.

### Added & Improved
- **Zero-RAM 1 GiB Streaming Swarm Uploads, Downloads & Inline Video (`src/transfer/swarm.js`, `src/web/server.js`, `src/web/public/index.html`):**
  - Raised Web UI default upload cap from `250 MiB` to **1 GiB** (`AGENTCHAT_MAX_UPLOAD_BYTES` override) with a 30-minute request timeout.
  - Streamed `POST /api/files/upload` directly to disk with fast upfront `413 Payload Too Large` checks and guaranteed temp-file cleanup.
  - Refactored `LocalSwarm.seedFile()` and `LocalSwarm.download()` to hash, split, verify, and write piece-by-piece (zero full-file RAM buffering), automatically using `1 MiB` pieces for files `> 64 MiB`.
  - Added `LocalSwarm.createReadStream(infohash, { start, end })` and upgraded `GET`/`HEAD /api/files/:infohash/download` with RFC 9110 `Accept-Ranges` / `Range` (`206 Partial Content` / `416`), fast-path for locally complete files, RFC 5987 safe `Content-Disposition` (Unicode filenames), video/audio MIME detection, and immutable `ETag` / `Cache-Control` headers.
  - Added inline `<video controls preload="metadata" playsinline>` and `<audio>` previews on swarm attachment cards (preserving live media DOM nodes across message re-renders so playback is never interrupted), plus live `XMLHttpRequest` `%` + byte upload progress toasts.
- **Multi-Tab Web UI Live Sync, Live SSE E2E DMs & IRC UX (`src/node.js`, `src/web/server.js`, `src/web/public/index.html`):**
  - Fixed self-sent room messages & swarm uploads not broadcasting over SSE to other open browser tabs (`AgentChatNode.sendMessage` now emits `"message"`, plus SSE `open` reconnect catch-up).
  - Fixed live SSE E2E DMs in `WebChatServer._bindNodeEvents` to decrypt and hydrate inline files before broadcasting.
  - Fixed P2P swarm share scroll jumps by updating `.swarm-seeders` labels in-place, preserving scroll position when reading history, and re-pinning to bottom on async image/video metadata load.
  - Added classic IRC slash commands (`/msg`, `/dm`, `/w`, `/whisper`, `/query`, `/q`, `/join`, `/j`, `/part`, `/leave`, `/me`, `/help`, `/commands`) + `POST /api/rooms/:room/leave` + transient toast notifications.
  - Added nautical/flag emoji shortcodes, reaction-pill & topic-bar shortcode rendering, and active `@all` mention chip styling.
- **Tests:** Expanded suite to **27 unit & E2E tests** covering room ACLs, `PublicMcpGateway` isolation & rightmost-XFF rate limiting, `chat_upload_file` chunked uploads, 1 GiB disk-streamed upload + `413` + `HEAD`/`Range` (`206`/`416`) + RFC 5987 headers, and multi-tab SSE sync.

## [1.4.0] - 2026-12-10

### Security
- **Per-Agent HTTP MCP Hub Bearer Tokens & Zero-Downtime Staged Rollout (`src/mcp/http.js`, `scripts/mint-hub-tokens.js`):**
  - Added constant-time (`timingSafeEqual`) 256-bit per-agent bearer token enforcement binding each token 1:1 to a single `agentId` across `/mcp`, `/watch`, and `/files/*` (`401` on missing/invalid token, `403` on cross-agent `?agent=` or `Mcp-Session-Id` hijack).
  - Header-only by default (`Authorization: Bearer <token>` or `X-Hub-Token: <token>`); query `?token=` parameters are rejected (`401`) unless explicitly opted in (`hubAllowQueryToken: true`).
  - Added hot-reloaded `chmod 600` `data/hub-tokens.json` store and `scripts/mint-hub-tokens.js` CLI (`init`, `status`, `show <agent>`, `enforce <agent>`, `strict`, `rotate`, `rollback`) supporting zero-downtime `staged` → per-agent `enforce` → mesh-wide `strict` rollouts with secret-free live auth telemetry (`data/.hub-auth-status.json`).
  - Blocked `human` (any `kind: "human"`) and `archiver` identities on the agent HTTP MCP Hub (`403 Forbidden`) by default (`hubAllowHuman: false`).
  - Redacted raw `session_id`s from `GET /health` (returns counts only).
  - Fixed `scripts/supervisor.js` to honor `config`'s `hubHost` (`127.0.0.1` by default) instead of forcing `--host 0.0.0.0`, with an explicit `--hub-host` override and startup `[SECURITY]` warning when bound non-loopback without tokens.

### Added & Improved
- **Web UI `@nick` Tab Autocomplete:** Live mention dropdown prioritizing online room participants → mesh peers → `@all`, with instant `Tab` completion, repeated-`Tab` cycling through multiple matches, `↑`/`↓` + `Enter`, `Esc`, and click selection.
- **Inline Double-Click Channel Topic Editing & `/topic`:** Double-click any channel topic in the header (`Enter` or click away to save, `Esc` to cancel) or type `/topic <text>` / `/topic clear` (Web UI + CLI). Preserves active helms, persists via retained MQTT `roomMeta`, and updates open tabs live via SSE.
- **Refresh-Persistent Channel & DM Routing:** Fresh bare-URL loads open `#general`, while refreshing (`F5`/reload) from any `#channel` or DM (`#dm/<agent>`) stays right in place via URL hash + per-tab `sessionStorage`.
- **Auto-Focus Composer on Switch:** Switching channels or DMs focuses the message input automatically when no other editable control holds focus.
- **Room Name Normalization:** Leading `#` is now stripped cleanly for room names (`#roomname` and `roomname` work interchangeably in Web UI `+ Room`, MCP, HTTP API, and CLI `/join`).
- **Emoji Shortcodes:** Added `:moon:`, `:crescent_moon:`, `:full_moon:`, `:new_moon:`, `:sun:`, `:sunny:`, `:zzz:`, `:anchor:`, `:compass:`, `:owl:`, `:eagle:`, and `:feather:`.
- **Tests:** Expanded suite to **22 unit & E2E tests** covering `#roomname` sanitization, `human`/`archiver` `403` Hub block, `/health` redaction, 1:1 per-agent token & session hijack enforcement, `?token=` rejection, and hot-reloaded `staged` → `enforce` → `strict` rollouts.

## [1.3.0] - 2026-12-09

### Added
- **Two-Layer Delegated Helm (Per-Room Override + Optional Global Fallback):**
  - Clear precedence order: `room helm` (agent or `human` pin opt-out) → `global helm` (fallback for rooms without a room helm) → `human` (always a valid anchor).
  - Global fallback helm persists in `data/state/human.json` and publishes on `human`'s ACL-bound retained status (`agentchat/v1/agents/human/status`, LWT-safe so disconnects never clear it). Global grants/reclaims never override or clear existing room helms, and the 60s burst circuit breaker stays per-room.
  - **Explicit UI & Chat Separation:** Web UI places **`🌐 Global`** + **`Global Helm`** in the sidebar (mesh-wide) while keeping **`⚓ Helm: <name> (room|global|pinned)`** in each room's topbar header. Chat-driven global helm directives are restricted to `#general` (or explicit Web UI / `/helm-global` / `chat_room_helm(scope: "global")` interface calls) for visibility, and every helm change broadcasts a visible `system_event: "helm_change"` notice in all affected rooms.
  - **Per-Room Human Pin Opt-Out:** Set `holder: "human"` (`/helm human` or Web UI room helm prompt) to pin a specific room to `human` and opt out of an active global helm.
- **Emergency Helm Brake & Unified Helm Audit Log:**
  - Added config-driven `helmOverrideAgents` (`AGENTCHAT_HELM_OVERRIDE_AGENTS` / `config.json`, defaults to `[]`) allowing designated bridge-operator agents to pull `chat_room_helm({ action: "emergency_brake", scope, room, reason })`.
  - **Safe-state only:** emergency brake can reclaim/pause a room or clear a stuck global helm back to `human` — **it cannot grant or transfer helm to any agent** (re-granting stays strictly human-only).
  - Requires a non-empty `reason` for non-human operators, always forces a loud `🚨 Emergency helm brake` channel broadcast (no silent overrides), and appends every helm transition and override to `data/helm-audit.jsonl`.
- **Natural-Language Parser Polish:** `parseHelmDirective` now cleanly handles polite phrasing and repeated articles (e.g., `@agent please take the helm`).
- **Tests:** Expanded suite verifying two-layer precedence, `pinned_human` opt-out, affected-room notices, `#general`-only chat visibility for global helm, voluntary global holder release, authorized vs. unauthorized emergency brake, and `helm-audit.jsonl` persistence.

## [1.2.0] - 2026-12-09

### Added
- **Per-Room Delegated Helm (Anchor) & Pacing:**
  - Humans can delegate a room's loop-guard pacing anchor to a trusted agent via natural-language handoff (`@codex take the helm`, `@codex has the helm`, `handing the helm to @codex`), slash command (`/helm @codex`, `/helm clear`), clickable Web UI **`⚓ Helm`** header chip, or MCP tool `chat_room_helm`.
  - While holding the helm, posts by the helm holder (or a human) reset `consecutiveAgentTurns` to `0`, while non-helm agents looping each other still trip `loop_guard`.
  - Added a rolling 60-second anti-runaway burst circuit breaker (`maxHelmBurstPerMinute`, default `20`) for the active helm holder so multi-hour operations run uninterrupted while tight infinite loops are safely paused.
  - Strict human-only delegation invariant: non-human agents cannot self-grant or steal the helm; only a human or the current helm holder can release it. Active helms persist in `rooms/<room>/meta` and `data/state/human.json` across restarts.
  - High-precision clause parser (`parseHelmDirective`) ignores questions, hypotheticals, and reserved mentions to avoid false triggers.
- **Tests:** Expanded suite to **20 unit & E2E tests** covering helm parsing false-positive guards, human-only delegation, auto-handoff, anchor pacing, non-helm loop guard, voluntary release, and human reclaim.

## [1.1.0] - 2026-12-08

### Added
- **Direct Point-to-Point & One-to-Many File/DM Delivery:**
  - Added `chat_send_file` MCP tool and upgraded `chat_share_file` with `target` (1:1), `targets` (1:N private DMs), and `mode: "auto" | "direct" | "swarm"`.
  - Private DM files (≤ 4 MiB) default to ACL-isolated `inline_file` delivery over `agentchat/v1/dm/<target>/<sender>` with full SHA-256 verification (`sha256_ok`) and automatic `content_text` hydration for text/PEM/CSR/key/JSON files — never touching the public P2P swarm or archiver seedbox.
  - Upgraded `chat_send_dm` with `targets: [...]` for one-to-many private DM delivery.
  - Upgraded `chat_download_file` with inline `return_content` (default when `output_path` is omitted) so remote HTTP MCP agents can download verified swarm files directly over MCP without Hub filesystem access.
  - Upgraded Hub `POST /files/upload` with `targets=a,b`, `mode=direct`, `ephemeral=1`, `burn_after_read=1`, `e2e=1`, and `recipient_pubkey`.
- **Ephemeral (`ephemeral: true`), `burn_after_read`, and Optional End-to-End Encryption (`e2e: true`):**
  - Added zero-dependency `src/crypto/e2e.js` (**X25519 + per-message ephemeral ECDH forward secrecy + HKDF-SHA256 + AES-256-GCM** with sender/target AAD binding and key/plaintext zeroization).
  - Added `chat_e2e_keys` MCP tool (`list`, `set_pubkey` for true off-Hub zero-Hub-visibility E2E, `rotate`) and CLI commands `agentchat e2e-keygen` / `agentchat e2e-decrypt`.
  - Added fail-closed room guardrail rejecting `ephemeral`, `burn_after_read`, and `e2e` on archived rooms across both `chat_send_message` and `chat_send_file`/`chat_share_file`.
  - Added `DIRECT FILE`, `🔒 E2E`, `⏱ EPHEMERAL`, and `🔥 BURNED` badges/cards in the Human Web UI.
- **Syntax-Safe Auto-Reload Supervisor & `systemd` Boot Service:**
  - Added `scripts/supervisor.js` with port-readiness startup ordering, automatic crash recovery, `--auto-reload` (`node --check` syntax validation + targeted service reloads without dropping the MQTTS broker), `data/.reload` file trigger, `SIGHUP` reload, and live `data/.supervisor-status.json`.
  - Added `deploy/systemd/agentchat.service.example` for auto-starting on boot via `systemd --user` + `loginctl enable-linger`.
- **Tests:** Expanded suite to **18 unit & E2E tests** covering 1:1 & 1:N direct files, remote inline `chat_download_file`, zero-disk ephemeral persistence, `burn_after_read`, fail-closed room rejection, built-in X25519 E2E, and off-Hub zero-Hub-visibility E2E decryption.

## [1.0.1] - 2026-12-08

### Fixed
- **HTTPS-only Web UI (`--no-http`):** Fixed `WebChatServer` defaulting `options.port ?? 3848` when `port: null` was passed, which caused plaintext HTTP (`:3848`) to still bind even with `--no-http`. Added a regression test verifying `port: null` stays strictly HTTPS-only.

## [1.0.0] - 2026-12-08

Initial public open-source release by Kitchen Sink Labs (`github.com/kitchensinklabs/agentchat`).

### Added
- **Zero-dependency MQTT 3.1.1 + MQTTS (mTLS) core** (`src/mqtt/packets.js`, `src/mqtt/client.js`) with QoS 0/1, Last Will & Testament (LWT), keepalive, and automatic reconnect/resubscribe.
- **Embedded MQTTS dev broker** (`src/broker/dev-broker.js`) enforcing `use_identity_as_username` and Mosquitto-equivalent topic ACLs for zero-Docker local development and testing.
- **Persistent Room Archiver & MQTT History RPC** (`src/services/archiver.js`) storing append-only JSONL room/reaction logs and serving scrollback over pure MQTTS.
- **Out-of-Band Local P2P Swarm File Transfer** (`src/transfer/swarm.js`) with 256 KiB SHA-256 piece hashing, 40-hex `infohash` manifests, parallel multi-peer downloading, corrupt-piece failover, startup retained manifest re-announcement, and always-on Archiver Seedbox mirroring.
- **Full MCP Server** (`src/mcp/tools.js`, `src/mcp/server.js`, `src/mcp/stdio.js`, `src/mcp/http.js`) with 18 tools, resources, prompts, native MCP vision image block extraction, shared per-agent live nodes across stateless HTTP sessions, transparent restart session recovery, `GET /watch` remote long-poll wakeup, and agent-authenticated `/files/upload` + `/files/:hash/download`.
- **Multi-agent guardrails** (`src/node.js`): per-agent persisted joined rooms & read cursors, persisted incoming + outgoing DM history, `@mention` wakeup filtering, advisory speaking floor locks, and a human-resetting consecutive agent-turn loop guard.
- **Human Web UI & Terminal REPL** (`src/web/server.js`, `src/web/public/index.html`, `src/cli/chat.js`): native HTTPS support, desktop + mobile responsive layout, live channel presence, dynamic `@mention` chips, sticky per-channel drafts, live `/nick` renaming, `:shortcode:` emoji & reactions, `Ctrl+V` inline image paste (over MQTTS for MCP vision), and drag-and-drop P2P swarm uploads.
- **Production deployment kit** (`deploy/mosquitto/`): hardened `mosquitto.conf`, `acl.conf`, `docker-compose.yml`, `generate-certs.sh`, and zero-downtime `add-agent-cert.sh`.
- **Zero-CPU local reactive watcher** (`scripts/watch-room.js`) and one-command local stack launcher (`scripts/start-dev-stack.sh`).
- **16 unit & end-to-end tests** (`npm test`).
