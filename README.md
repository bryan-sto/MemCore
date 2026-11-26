# MemCore (Local Hybrid Memory Server v3.1.0)

MemCore is a local memory server for AI coding agents implementing the Model Context Protocol (MCP) over stdio alongside an HTTP REST API and web dashboard on `http://127.0.0.1:3111`. Built on Node.js (`22.5+`) with the built-in `node:sqlite` driver and local offline embeddings (`@xenova/transformers` / `all-MiniLM-L6-v2`), it requires zero native C++ build steps.

---

## Features

- **Hybrid Retrieval (FTS5 + BM25 + Vector + Concept Graph)**: Combines SQLite FTS5 keyword search (operator-escaped queries), unified BM25 ranking, unconditional top-K cosine vector similarity blending, 1-hop concept-graph expansion, and recency/confidence scoring via Reciprocal Rank Fusion (RRF).
- **Compact Vector Storage**: Stores 384-dimensional embeddings as 1,536-byte `Float32Array` BLOBs backed by an in-memory `vectorCache`, while remaining backward-compatible with legacy JSON embeddings and JSON-portable on `/export` and `/import`.
- **Single-Process + Multi-Instance Relay**: Runs stdio MCP and HTTP REST in one process, or automatically transitions secondary instances cleanly to HTTP-backed MCP relay mode on `EADDRINUSE` (`--daemon` supported for persistent HTTP hosts).
- **Lifecycle Hooks, Lessons, Slots & CCR**: Includes auto-capture hooks, confidence-reinforced lessons, size-limited persistent scratchpad slots, Context Compression Retrieval (CCR) cache, failure pattern mining, and budgeted context packs.
- **Built-in Web Dashboard (`/viewer`)**: Inspect and manage memories, sessions, lessons, slots, observations, token savings (`/gain`), and interactive concept relationship graphs.

---

## Architecture

```text
[Agent CLI / IDE]
   |
   +-- (stdio JSON-RPC) --> [ index.js / src/mcp.js ] <--> [ src/relay.js on EADDRINUSE ]
   |                              |
   +-- (HTTP /viewer) ----> [ src/http.js (127.0.0.1:3111) ]
                                  |
                                  v
                     [ src/db.js (SQLite + FTS5 + Float32 BLOBs) ]
```

### Module Layout (`src/`)

- `index.js`: Slim entrypoint handling CLI flags (`--daemon`), relay fast-path, HTTP startup, deferred embedding warmup + null-embedding backfill, and graceful shutdown.
- `src/config.js`: Environment and directory resolution (`MEMCORE_DIR`, `MEMCORE_PORT`, `VERSION` from `package.json`, 5 MB log rotation to `memcore.log.1`).
- `src/db.js`: SQLite schema initialization, WAL pragmas, prepared statement cache, and session resolution.
- `src/embeddings.js`: `@xenova/transformers` pipeline wrapper, 1,536-byte `Float32Array` BLOB codec, legacy JSON decoding, and `vectorCache`.
- `src/search.js`: `buildFtsQuery`, BM25 scoring, concept-graph expansion, and RRF hybrid search across memories and lessons.
- `src/memories.js`: Core CRUD, write deduplication with polarity checks, slot management, summarization, consolidation decay + orphan edge pruning, CCR cache, context packs, failure mining, and export/import.
- `src/hooks.js`: Lifecycle hook ingestion (`PostToolUse`, `UserPrompt`, `SessionStart`, `SessionEnd`, `Manual`) and verbosity preference updates.
- `src/http.js`: Loopback CORS, body size limits (2 MB default, 10 MB `/import`), optional `MEMCORE_API_KEY` bearer auth, static dashboard serving, and REST routes.
- `src/mcp.js`: 25 MCP tool definitions and stdio JSON-RPC handler.
- `src/relay.js`: Automatic `EADDRINUSE` relay forwarding to the active HTTP host with transient reconnect retry.
- `backup.js`: Atomic `VACUUM INTO` hot SQLite backups respecting `MEMCORE_DIR` into `backups/`.
- `hooks/auto-capture.js`: Portable agent lifecycle hook client with port `3112` fallback.

---

## Data Directory Resolution

MemCore resolves its data directory in order:
1. `MEMCORE_DIR` environment variable
2. Current repository/package directory if `db.sqlite` exists there
3. `~/.memcore`

Default bind address and port: `127.0.0.1:3111` (override port with `MEMCORE_PORT`).

---

## Security & Operational Controls

- **Loopback CORS**: Allows only `localhost`, `127.0.0.1`, or `'null'` origins.
- **Request Size Guards**: Enforces 2 MB max body on standard routes and 10 MB on `/agentmemory/import`, returning HTTP `413` with `Connection: close`.
- **Optional Bearer Auth**: When `MEMCORE_API_KEY` is set, requires `Authorization: Bearer <key>` on destructive routes (`DELETE` memories/lessons/slots/command logs, `POST /consolidate`, `POST /vacuum`, `POST /import`, `GET /export`).
- **Log Rotation**: Automatically rotates `memcore.log` to `memcore.log.1` at 5 MB.

---

## MCP Tools Supported

- **Memories**: `memory_save`, `memory_smart_search`, `memory_recall`, `memory_forget`, `memory_sessions`
- **Lessons**: `memory_lesson_save`, `memory_lesson_recall`, `memory_lesson_delete`
- **Slots**: `memory_slot_create`, `memory_slot_get`, `memory_slot_replace`, `memory_slot_append`, `memory_slot_list`, `memory_slot_delete`
- **Health, Graph & Portability**: `memory_consolidate`, `memory_diagnose`, `memory_reflect`, `memory_export`
- **Sessions, Hooks & CCR**: `memory_session_summarize`, `memory_hook`, `memory_ccr_store`, `memory_ccr_retrieve`, `memory_compression_safety`, `memory_mine_failures`, `memory_context_pack`

---

## HTTP REST Endpoints (Port 3111)

- **Dashboard**: `GET /viewer` (or `/`)
- **Health & Stats**: `GET /agentmemory/livez`, `GET /agentmemory/stats`, `GET /agentmemory/diagnostics`
- **Memories**: `GET /agentmemory/memories`, `POST /agentmemory/remember`, `PUT|PATCH|DELETE /agentmemory/memories/:id`, `POST /agentmemory/smart-search`, `GET /agentmemory/observations`
- **Sessions & Hooks**: `GET /agentmemory/sessions`, `POST /agentmemory/session/start`, `POST /agentmemory/session/end`, `POST /agentmemory/session/summarize`, `POST /agentmemory/hook`
- **Lessons**: `GET|POST /agentmemory/lessons`, `DELETE /agentmemory/lessons/:id`, `POST /agentmemory/lessons/search`
- **Slots**: `GET /agentmemory/slots`, `GET /agentmemory/slot/:label`, `POST /agentmemory/slot/create`, `POST /agentmemory/slot/replace`, `POST /agentmemory/slot/append`, `DELETE /agentmemory/slot/:label`
- **Graph, Maintenance & Portability**: `GET /agentmemory/concepts`, `POST /agentmemory/consolidate`, `GET /agentmemory/export`, `POST /agentmemory/import`, `GET /agentmemory/context-pack`
- **CCR & Telemetry**: `POST /agentmemory/ccr/store`, `GET|POST /agentmemory/ccr/retrieve`, `GET|POST /agentmemory/compression-safety`, `GET|POST /agentmemory/mine-failures`, `POST /agentmemory/command/log`, `GET /agentmemory/gain`, `GET /agentmemory/command/history`, `DELETE /agentmemory/command/logs`

---

## Setup, Backup & Tests

### Startup Configuration

Register MemCore in `~/.gemini/config/mcp_config.json` (Antigravity) or `~/.gemini/settings.json` (Gemini CLI):

```json
"agentmemory": {
  "command": "C:/Program Files/nodejs/node.exe",
  "args": [
    "D:/Personal Project/am/index.js"
  ],
  "env": {
    "MEMCORE_DIR": "D:/Personal Project/am",
    "MEMCORE_PORT": "3111"
  },
  "cwd": "D:/Personal Project/am"
}
```

### Hot Backup

```powershell
node backup.js
```

Creates an atomic `VACUUM INTO` snapshot in `backups/`.

### Verification Suites

Run against an isolated temporary `MEMCORE_DIR` and test port so the live `db.sqlite` is untouched:

```powershell
node test_am_fixes.js
node test_remediation.js
node full-test.js
node test_improvements.js
```
