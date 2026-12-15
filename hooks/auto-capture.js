#!/usr/bin/env node
/**
 * MemCore Auto-Capture Hook Script
 *
 * Reads a JSON hook payload from stdin, enriches it, and POSTs it to the
 * MemCore server at POST /agentmemory/hook.
 *
 * Compatible with:
 *   - Claude Code hook format (hooks in ~/.claude/settings.json)
 *   - Codex CLI hook format
 *   - Any stdio-based hook runner that sends JSON on stdin
 *   - Direct invocation: echo '{"event":"Manual","content":"..."}' | node auto-capture.js
 *
 * Environment variables:
 *   MEMCORE_PORT  - override default port 3111
 *   MEMCORE_EVENT - override event type (PostToolUse|UserPrompt|SessionStart|SessionEnd|Manual)
 *
 * Exit codes:
 *   0 - always exits 0 (success, skipped, or server unreachable) so hook runners do not block the agent
 */

const http = require('http');

const HAS_EXPLICIT_PORT = Boolean(process.env.MEMCORE_PORT);
const PORT  = parseInt(process.env.MEMCORE_PORT || '3111', 10);
const EVENT = process.env.MEMCORE_EVENT || '';

function postToMemcore(payload, targetPort = PORT, canFallback = !HAS_EXPLICIT_PORT && targetPort === 3111) {
  const body = JSON.stringify(payload);
  const opts = {
    hostname: '127.0.0.1',
    port:     targetPort,
    path:     '/agentmemory/hook',
    method:   'POST',
    headers:  { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
  };

  const req = http.request(opts, res => {
    let data = '';
    res.on('data', c => data += c);
    res.on('end', () => {
      process.exit(0);
    });
  });

  req.on('error', err => {
    const isConnRefused = err && (
      err.code === 'ECONNREFUSED' ||
      (Array.isArray(err.errors) && err.errors.some(e => e && e.code === 'ECONNREFUSED'))
    );
    if (isConnRefused && canFallback) {
      postToMemcore(payload, 3112, false);
      return;
    }
    process.exit(0);
  });

  req.setTimeout(2000, () => { req.destroy(); process.exit(0); });
  req.write(body);
  req.end();
}

function processPayload(raw) {
  let payload = {};

  if (raw && raw.trim()) {
    try {
      const parsed = JSON.parse(raw.trim());
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        payload = parsed;
      } else if (parsed !== null) {
        payload = { event: 'Manual', content: raw.trim() };
      }
    } catch (_) {
      payload = { event: 'Manual', content: raw.trim() };
    }
  }

  if (EVENT) payload.event = EVENT;
  if (!payload.event) payload.event = 'Manual';

  if (payload.event === 'Manual' && !payload.content) {
    process.exit(0);
  }

  postToMemcore(payload);
}

if (process.stdin.isTTY) {
  processPayload('');
} else {
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => { raw += chunk; });
  process.stdin.on('end', () => {
    processPayload(raw);
  });
}

