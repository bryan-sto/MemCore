'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..');
const PORT = parseInt(process.env.MEMCORE_PORT || '3111', 10);
const HOST = process.env.MEMCORE_HOST || '127.0.0.1';
const IS_DAEMON = process.argv.includes('--daemon');

/**
 * Resolve the MemCore data directory from env, repo root DB presence, or ~/.memcore.
 * @returns {string}
 */
function resolveMemcoreDir() {
  if (process.env.MEMCORE_DIR) return process.env.MEMCORE_DIR;
  if (fs.existsSync(path.join(ROOT_DIR, 'db.sqlite'))) return ROOT_DIR;
  const fallback = path.join(os.homedir(), '.memcore');
  if (!fs.existsSync(fallback)) {
    try { fs.mkdirSync(fallback, { recursive: true }); } catch (_) {}
  }
  return fallback;
}

const MEMCORE_DIR = resolveMemcoreDir();
const DB_PATH = path.join(MEMCORE_DIR, 'db.sqlite');
const LOG_FILE = path.join(MEMCORE_DIR, 'memcore.log');
const VERSION = require('../package.json').version;

const defaultProject = process.env.PROJECT_NAME || path.basename(process.cwd()) || 'default';
const defaultCwd = process.cwd();

// Auto-capture filter: tool names containing these strings are ignored (too noisy)
const HOOK_IGNORE_TOOLS = new Set([
  'read_url_content', 'list_dir', 'list_permissions', 'manage_task',
  'manage_subagents', 'schedule',
]);

// Minimum content length to auto-save from a hook (avoid saving trivial results)
const HOOK_MIN_CONTENT_LEN = 80;

// Reuses the same failure vocabulary as mineFailures() so "what counts as a
// failure" stays in one place. Used to auto-derive lessons: if a tool call
// fails, then a later call to the *same* tool succeeds within the window,
// that failure->fix pair is worth remembering as a lesson, not just a memory.
const FAILURE_PATTERN = /error|failed|exception|rejected|timeout|exit code [1-9]/i;
const LESSON_RETRY_WINDOW_MS = 30 * 60 * 1000; // 30 minutes
const LOG_MAX_BYTES = parseInt(process.env.MEMCORE_LOG_MAX_BYTES || '', 10) || (5 * 1024 * 1024); // 5 MB

let loggingInitialized = false;

/**
 * Initialize stderr-tee file logging with 5 MB rotation.
 */
function initLogging() {
  if (loggingInitialized) return;
  loggingInitialized = true;

  if (!fs.existsSync(MEMCORE_DIR)) {
    fs.mkdirSync(MEMCORE_DIR, { recursive: true });
  }

  let currentLogSize = 0;
  try {
    if (fs.existsSync(LOG_FILE)) {
      currentLogSize = fs.statSync(LOG_FILE).size;
      if (currentLogSize > LOG_MAX_BYTES) {
        fs.renameSync(LOG_FILE, LOG_FILE + '.1');
        currentLogSize = 0;
      }
    }
  } catch (_) {}

  let logFd = null;
  try {
    logFd = fs.openSync(LOG_FILE, 'a');
  } catch (_) {}
  const origErr = console.error;
  console.error = function (...args) {
    const msg = args.map(a => {
      if (a instanceof Error) return a.stack;
      if (typeof a === 'object') {
        try { return JSON.stringify(a, null, 2); } catch { return String(a); }
      }
      return String(a);
    }).join(' ');
    const line = `[${new Date().toISOString()}] ${msg}\n`;
    currentLogSize += Buffer.byteLength(line, 'utf8');
    if (currentLogSize > LOG_MAX_BYTES) {
      try {
        if (logFd !== null) {
          fs.closeSync(logFd);
          logFd = null;
        }
        fs.renameSync(LOG_FILE, LOG_FILE + '.1');
        currentLogSize = Buffer.byteLength(line, 'utf8');
      } catch (_) {}
      if (logFd === null) {
        try { logFd = fs.openSync(LOG_FILE, 'a'); } catch (_) {}
      }
    }
    if (logFd !== null) {
      try { fs.writeSync(logFd, line); } catch (_) {}
    }
    origErr.apply(console, args);
  };

  console.error(`[MemCore v${VERSION}] Starting up. DB: ${DB_PATH}`);
}

module.exports = {
  ROOT_DIR,
  PORT,
  HOST,
  IS_DAEMON,
  resolveMemcoreDir,
  MEMCORE_DIR,
  DB_PATH,
  LOG_FILE,
  VERSION,
  defaultProject,
  defaultCwd,
  HOOK_IGNORE_TOOLS,
  HOOK_MIN_CONTENT_LEN,
  FAILURE_PATTERN,
  LESSON_RETRY_WINDOW_MS,
  LOG_MAX_BYTES,
  initLogging,
};
