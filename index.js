'use strict';

/**
 * MemCore v3 - Lightweight SQLite-based local memory server for AI coding agents.
 */

const { PORT, HOST, initLogging } = require('./src/config.js');
const { initDb, closeDb, prepare, exec, resolveSessionId, bootstrapRESTSession } = require('./src/db.js');
const {
  encodeEmbedding,
  decodeEmbedding,
  cosineSimilarity,
  getEmbedding,
  backfillNullEmbeddings,
} = require('./src/embeddings.js');
const { summarizeSession, consolidateDatabase } = require('./src/memories.js');
const { createHttpServer } = require('./src/http.js');
const { attachMcpStdio } = require('./src/mcp.js');
const { checkServerAlive, runMcpRelayMode } = require('./src/relay.js');

/**
 * Initialize SQLite, HTTP REST API, MCP stdio handler, embedding warmup, and auto-consolidation.
 */
function startFullServer() {
  initDb();
  const server = createHttpServer();
  let isShuttingDown = false;

  async function shutdown(signal) {
    if (isShuttingDown) return;
    isShuttingDown = true;
    console.error(`[MemCore] ${signal} - auto-summarizing and closing.`);
    try {
      const sid = resolveSessionId();
      await summarizeSession(sid);
      prepare('UPDATE sessions SET ended_at = ? WHERE id = ? AND ended_at IS NULL')
        .run(new Date().toISOString(), sid);
    } catch (_) {}
    try { exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch (_) {}
    closeDb();
    try { server.close(); } catch (_) {}
    process.exit(0);
  }

  server.listen(PORT, HOST, () => {
    console.error(`[MemCore REST] http://${HOST}:${PORT}`);
    bootstrapRESTSession();
    attachMcpStdio(shutdown);

    // Defer embedding model warmup until listen succeeds so EADDRINUSE racers skip ~200 MB Wasm alloc
    getEmbedding('warmup').then(() => {
      console.error('[MemCore] Local embedding pipeline pre-loaded and warmed up.');
      backfillNullEmbeddings().catch((err) => {
        console.error('[MemCore] Embedding backfill error:', err.message);
      });
    }).catch((err) => {
      console.error('[MemCore] Local embedding pre-load failed:', err.message);
    });

    // Automate memory decay/consolidation in the background every 6 hours
    setInterval(() => {
      try {
        consolidateDatabase();
      } catch (err) {
        console.error('[MemCore Auto-Consolidate Error]', err.message);
      }
    }, 6 * 60 * 60 * 1000).unref();
  }).on('error', err => {
    if (err.code === 'EADDRINUSE') {
      console.error(`[MemCore] Port ${PORT} in use - transitioning to relay mode.`);
      closeDb();
      runMcpRelayMode();
    } else {
      console.error('[MemCore] HTTP error:', err);
    }
  });
}

// Boot sequence: check if server alive first, then decide path
if (require.main === module) {
  initLogging();
  (async () => {
    const alive = await checkServerAlive();
    if (alive) {
      await runMcpRelayMode();
      return;
    }
    startFullServer();
  })();
}

module.exports = { encodeEmbedding, decodeEmbedding, cosineSimilarity, startFullServer };
