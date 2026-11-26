'use strict';

const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');
const { DB_PATH, defaultProject, defaultCwd } = require('./config.js');

let db = null;
const stmtCache = new Map();
let currentSessionId = crypto.randomUUID();

/**
 * Initialize SQLite database, pragmas, schema, migrations, and FTS5 tables.
 * @param {string} [dbPath]
 * @returns {DatabaseSync}
 */
function initDb(dbPath = DB_PATH) {
  if (db) return db;

  try {
    db = new DatabaseSync(dbPath);
    stmtCache.clear();

    // WAL mode for concurrent reads; NORMAL sync is safe and fast with WAL
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA synchronous  = NORMAL;');
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec('PRAGMA busy_timeout = 5000;');
    db.exec('PRAGMA auto_vacuum  = INCREMENTAL;');
    db.exec('PRAGMA cache_size   = -8000;'); // 8 MB page cache

    db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id         TEXT PRIMARY KEY,
        project    TEXT NOT NULL,
        cwd        TEXT NOT NULL,
        started_at TEXT NOT NULL,
        ended_at   TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project);
      CREATE INDEX IF NOT EXISTS idx_sessions_started ON sessions(started_at DESC);
    `);

    db.exec(`
      CREATE TABLE IF NOT EXISTS observations (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        type       TEXT NOT NULL,
        content    TEXT NOT NULL,
        timestamp  TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_obs_session   ON observations(session_id);
      CREATE INDEX IF NOT EXISTS idx_obs_timestamp ON observations(timestamp DESC);
    `);

    db.exec(`
      CREATE TABLE IF NOT EXISTS memories (
        id         TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        content    TEXT NOT NULL,
        type       TEXT NOT NULL DEFAULT 'observation',
        concepts   TEXT,
        files      TEXT,
        project    TEXT,
        timestamp  TEXT NOT NULL,
        confidence REAL DEFAULT 1.0,
        embedding  TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_mem_project   ON memories(project);
      CREATE INDEX IF NOT EXISTS idx_mem_timestamp ON memories(timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_mem_session   ON memories(session_id);
      CREATE INDEX IF NOT EXISTS idx_mem_type      ON memories(type);
    `);

    // Ensure memories table has the confidence column for existing databases
    try {
      db.exec('ALTER TABLE memories ADD COLUMN confidence REAL DEFAULT 1.0;');
      console.error('[MemCore] Added confidence column to memories table.');
    } catch (_) {}

    // Ensure memories table has the embedding column for existing databases
    try {
      db.exec('ALTER TABLE memories ADD COLUMN embedding TEXT;');
      console.error('[MemCore] Added embedding column to memories table.');
    } catch (_) {}

    db.exec(`
      CREATE TABLE IF NOT EXISTS lessons (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        content    TEXT UNIQUE NOT NULL,
        context    TEXT,
        confidence REAL DEFAULT 1.0,
        project    TEXT,
        tags       TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_lessons_project    ON lessons(project);
      CREATE INDEX IF NOT EXISTS idx_lessons_confidence ON lessons(confidence DESC);
    `);

    db.exec(`
      CREATE TABLE IF NOT EXISTS slots (
        label       TEXT PRIMARY KEY,
        content     TEXT,
        size_limit  INTEGER DEFAULT 1048576,
        description TEXT,
        pinned      INTEGER DEFAULT 0,
        scope       TEXT DEFAULT 'global',
        updated_at  TEXT NOT NULL
      );
    `);

    // concept_edges: tracks which concepts co-occur in the same memory (for query expansion)
    db.exec(`
      CREATE TABLE IF NOT EXISTS concept_edges (
        concept_a  TEXT NOT NULL,
        concept_b  TEXT NOT NULL,
        weight     INTEGER DEFAULT 1,
        project    TEXT,
        PRIMARY KEY (concept_a, concept_b, project)
      );
      CREATE INDEX IF NOT EXISTS idx_edges_a ON concept_edges(concept_a, project);
      CREATE INDEX IF NOT EXISTS idx_edges_b ON concept_edges(concept_b, project);
    `);

    db.exec(`
      CREATE TABLE IF NOT EXISTS command_logs (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp    TEXT NOT NULL,
        project      TEXT NOT NULL,
        command      TEXT NOT NULL,
        input_t      INTEGER NOT NULL,
        output_t     INTEGER NOT NULL,
        saved_t      INTEGER NOT NULL,
        pct          REAL NOT NULL,
        exec_ms      INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_cmd_timestamp ON command_logs(timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_cmd_project ON command_logs(project);
    `);

    // ccr_cache: stores raw tool outputs for pyrtk compressed ref cache (CCR)
    db.exec(`
      CREATE TABLE IF NOT EXISTS ccr_cache (
        ref                TEXT PRIMARY KEY,
        original           TEXT NOT NULL,
        created_at         REAL NOT NULL,
        ttl_seconds        INTEGER DEFAULT 86400,
        source_tool        TEXT,
        last_referenced_at REAL
      );
      CREATE INDEX IF NOT EXISTS idx_ccr_created ON ccr_cache(created_at);
    `);

    // Ensure memories table has the source column for existing databases
    try {
      db.exec('ALTER TABLE memories ADD COLUMN source TEXT DEFAULT "mcp";');
      console.error('[MemCore] Added source column to memories table.');
    } catch (_) {}

    // Ensure memories table has the last_referenced_at column for existing databases
    try {
      db.exec('ALTER TABLE memories ADD COLUMN last_referenced_at TEXT;');
      console.error('[MemCore] Added last_referenced_at column to memories table.');
    } catch (_) {}

    // FTS5 virtual tables
    try {
      db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts     USING fts5(content, concepts, files, content_id UNINDEXED);
        CREATE VIRTUAL TABLE IF NOT EXISTS lessons_fts      USING fts5(content, context, content_id UNINDEXED);
      `);
      try { db.exec('DROP TABLE IF EXISTS observations_fts;'); } catch (_) {}
      console.error('[MemCore] FTS5 initialized.');
    } catch (ftsErr) {
      console.error('[MemCore] FTS5 unavailable; falling back to LIKE.', ftsErr.message);
    }

    return db;
  } catch (dbErr) {
    console.error('[MemCore] Fatal: could not open DB.', dbErr);
    process.exit(1);
  }
}

/**
 * Return the active DatabaseSync handle, throwing if initDb() has not run.
 * @returns {DatabaseSync}
 */
function getDb() {
  if (!db) {
    throw new Error('[MemCore] Database not initialized. Call initDb() first.');
  }
  return db;
}

/**
 * Close the active SQLite connection and clear cached prepared statements.
 */
function closeDb() {
  stmtCache.clear();
  if (db) {
    try { db.close(); } catch (_) {}
    db = null;
  }
}

/**
 * Prepare (and cache per open connection) a SQLite statement.
 * @param {string} sql
 * @returns {object}
 */
function prepare(sql) {
  const conn = getDb();
  let stmt = stmtCache.get(sql);
  if (!stmt) {
    stmt = conn.prepare(sql);
    stmtCache.set(sql, stmt);
  }
  return stmt;
}

/**
 * Execute raw SQL statements on the active database connection.
 * @param {string} sql
 */
function exec(sql) {
  return getDb().exec(sql);
}

/**
 * Run a synchronous callback inside an ACID BEGIN/COMMIT/ROLLBACK transaction.
 * @param {Function} fn
 * @returns {*}
 */
function withTransaction(fn) {
  const conn = getDb();
  conn.exec('BEGIN TRANSACTION;');
  try {
    const result = fn(conn);
    conn.exec('COMMIT;');
    return result;
  } catch (err) {
    try { conn.exec('ROLLBACK;'); } catch (_) {}
    throw err;
  }
}

function getCurrentSessionId() {
  return currentSessionId;
}

function setCurrentSessionId(id) {
  currentSessionId = id;
  return currentSessionId;
}

/**
 * Resolve an active session ID for a project/cwd, creating one lazily if needed.
 * @param {string|null} sid
 * @param {string} [project]
 * @param {string} [cwd]
 * @returns {string}
 */
function resolveSessionId(sid, project = '', cwd = '') {
  if (sid) return sid;
  const targetProject = project || defaultProject;
  const targetCwd = cwd || defaultCwd;
  try {
    if (cwd) {
      const row = prepare(
        'SELECT id FROM sessions WHERE project = ? AND cwd = ? AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1'
      ).get(targetProject, targetCwd);
      if (row) return row.id;
    }
    const rowProj = prepare(
      'SELECT id FROM sessions WHERE project = ? AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1'
    ).get(targetProject);
    if (rowProj) return rowProj.id;

    const newId = crypto.randomUUID();
    const ts = new Date().toISOString();
    prepare('INSERT INTO sessions (id, project, cwd, started_at) VALUES (?, ?, ?, ?)').run(
      newId,
      targetProject,
      targetCwd,
      ts
    );
    console.error(`[MemCore] Auto-started new session for project: ${targetProject} (id: ${newId})`);
    return newId;
  } catch (err) {
    console.error('[MemCore] Error in resolveSessionId:', err.message);
  }
  return currentSessionId;
}

/**
 * Close orphaned sessions from prior runs and start a fresh REST session.
 */
function bootstrapRESTSession() {
  try {
    const orphanTs = new Date().toISOString();
    const orphanResult = prepare(
      'UPDATE sessions SET ended_at = ? WHERE ended_at IS NULL'
    ).run(orphanTs);
    if (orphanResult.changes > 0) {
      console.error(`[MemCore] Closed ${orphanResult.changes} orphaned session(s) from previous run(s).`);
    }

    const newId = crypto.randomUUID();
    const ts = new Date().toISOString();
    prepare('INSERT INTO sessions (id, project, cwd, started_at) VALUES (?, ?, ?, ?)').run(
      newId,
      defaultProject,
      defaultCwd,
      ts
    );
    currentSessionId = newId;
    console.error(`[MemCore] REST started session: ${currentSessionId} (project: ${defaultProject})`);
  } catch (e) {
    console.error('[MemCore] Error bootstrapping REST session:', e.message);
  }
}

/**
 * Attach to an active session for defaultProject/defaultCwd or start a new one for MCP.
 */
function bootstrapMCPSession() {
  try {
    const row = prepare(
      'SELECT id, project FROM sessions WHERE project = ? AND cwd = ? AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1'
    ).get(defaultProject, defaultCwd);
    if (row) {
      currentSessionId = row.id;
      console.error(`[MemCore] MCP connected to active session: ${currentSessionId} (project: ${row.project})`);
    } else {
      const newId = crypto.randomUUID();
      const ts = new Date().toISOString();
      prepare('INSERT INTO sessions (id, project, cwd, started_at) VALUES (?, ?, ?, ?)').run(
        newId,
        defaultProject,
        defaultCwd,
        ts
      );
      currentSessionId = newId;
      console.error(`[MemCore] MCP started new session: ${currentSessionId} (project: ${defaultProject})`);
    }
  } catch (e) {
    console.error('[MemCore] Error bootstrapping MCP session:', e.message);
  }
}

module.exports = {
  initDb,
  getDb,
  closeDb,
  prepare,
  exec,
  withTransaction,
  getCurrentSessionId,
  setCurrentSessionId,
  resolveSessionId,
  bootstrapRESTSession,
  bootstrapMCPSession,
};
