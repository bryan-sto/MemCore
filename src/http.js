'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const {
  VERSION,
  ROOT_DIR,
  MEMCORE_DIR,
  defaultProject,
  defaultCwd,
} = require('./config.js');
const {
  prepare,
  resolveSessionId,
  getCurrentSessionId,
  setCurrentSessionId,
} = require('./db.js');
const {
  getEmbedding,
  encodeEmbedding,
  decodeEmbedding,
  vectorCache,
} = require('./embeddings.js');
const { searchMemories, searchLessons, indexConceptEdges } = require('./search.js');
const {
  saveMemory,
  deleteMemory,
  saveLesson,
  deleteLesson,
  createSlot,
  getSlot,
  replaceSlot,
  appendSlot,
  deleteSlot,
  summarizeSession,
  consolidateDatabase,
  ccrStore,
  ccrRetrieve,
  getCompressionSafetyScore,
  mineFailures,
  buildContextPack,
  exportAll,
  importAll,
} = require('./memories.js');
const { processHookEvent } = require('./hooks.js');
const { toolsRegistry, executeMcpTool } = require('./mcp.js');

const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024;
const IMPORT_MAX_BODY_BYTES = 10 * 1024 * 1024;
const LOOPBACK_ORIGIN_RE = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i;

/** Parse a positive integer query parameter, returning fallback on NaN or <= 0. */
function parsePositiveInt(raw, fallback) {
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** Check whether an HTTP Origin header is allowed (null or loopback). */
function isAllowedOrigin(origin) {
  return origin === 'null' || (typeof origin === 'string' && LOOPBACK_ORIGIN_RE.test(origin));
}

/** Determine whether a route requires bearer auth when MEMCORE_API_KEY is set. */
function isProtectedRoute(pathName, method) {
  if (pathName === '/agentmemory/export' && method === 'GET') return true;
  if (pathName === '/agentmemory/import' && method === 'POST') return true;
  if (pathName === '/agentmemory/mcp-call' && method === 'POST') return true;
  if (pathName === '/agentmemory/command/logs' && method === 'DELETE') return true;
  if ((pathName === '/agentmemory/consolidate' || pathName === '/agentmemory/vacuum') && method === 'POST') return true;
  if (method === 'DELETE' && (
    /^\/agentmemory\/memories\/[^/]+$/.test(pathName) ||
    /^\/agentmemory\/lessons\/[^/]+$/.test(pathName) ||
    /^\/agentmemory\/slot\/[^/]+$/.test(pathName)
  )) return true;
  return false;
}

/** Validate Authorization: Bearer <token> header against MEMCORE_API_KEY using timing-safe comparison. */
function isAuthorizedRequest(req) {
  const apiKey = process.env.MEMCORE_API_KEY;
  if (!apiKey) return true;
  const auth = req.headers.authorization;
  if (typeof auth !== 'string' || !auth.startsWith('Bearer ')) return false;
  const token = auth.slice('Bearer '.length);
  const a = Buffer.from(token, 'utf8');
  const b = Buffer.from(apiKey, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/** Apply CORS headers for allowed loopback origins. */
function applyCorsHeaders(req, res) {
  const origin = req.headers.origin;
  if (isAllowedOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
}

/** Route an HTTP request under /agentmemory/* to the corresponding handler. */
async function routeHttpRequest(url, method, body, sendJson) {
  const parsedUrl = new URL(url, 'http://localhost');
  const pathName = parsedUrl.pathname;
  const projectParam = parsedUrl.searchParams.get('project') || '';

  // GET /agentmemory/livez
  if (pathName === '/agentmemory/livez') {
    sendJson(200, { status: 'ok', service: 'memcore', version: VERSION, session: getCurrentSessionId() });
    return;
  }

  // GET /agentmemory/tools-list - used by relay instances to forward tools/list
  if (pathName === '/agentmemory/tools-list' && method === 'GET') {
    sendJson(200, toolsRegistry);
    return;
  }

  // POST /agentmemory/mcp-call - used by relay instances to forward tools/call
  if (pathName === '/agentmemory/mcp-call' && method === 'POST') {
    const { name, arguments: args } = body || {};
    try {
      const result = await executeMcpTool(name, args || {});
      sendJson(200, result);
    } catch (err) {
      sendJson(500, { error: err.message });
    }
    return;
  }

  // GET /agentmemory/diagnostics | /stats
  if (pathName === '/agentmemory/diagnostics' || pathName === '/agentmemory/stats') {
    sendJson(200, {
      active_session:  resolveSessionId(null, projectParam),
      active_sessions: prepare('SELECT count(*) as c FROM sessions WHERE ended_at IS NULL').get().c,
      total_sessions:  prepare('SELECT count(*) as c FROM sessions').get().c,
      sessions:        prepare('SELECT count(*) as c FROM sessions').get().c,
      memories:        prepare('SELECT count(*) as c FROM memories').get().c,
      observations:    prepare('SELECT count(*) as c FROM observations').get().c,
      lessons:         prepare('SELECT count(*) as c FROM lessons').get().c,
      slots:           prepare('SELECT count(*) as c FROM slots').get().c,
      concept_edges:   prepare('SELECT count(*) as c FROM concept_edges').get().c,
    });
    return;
  }

  // GET /agentmemory/export
  if (pathName === '/agentmemory/export' && method === 'GET') {
    sendJson(200, exportAll());
    return;
  }

  // POST /agentmemory/import
  if (pathName === '/agentmemory/import' && method === 'POST') {
    try {
      await importAll(body);
      sendJson(200, { success: true, message: 'Database imported successfully.' });
    } catch (err) {
      console.error('[MemCore Import Error]', err);
      sendJson(500, { error: err.message });
    }
    return;
  }

  // GET /agentmemory/projects
  if (pathName === '/agentmemory/projects' && method === 'GET') {
    const rows = prepare(`
      SELECT DISTINCT project FROM (
        SELECT project FROM sessions
        UNION
        SELECT project FROM memories
      )
      WHERE project IS NOT NULL AND project != ''
      ORDER BY project ASC
    `).all();
    sendJson(200, rows.map(r => r.project));
    return;
  }

  // GET /agentmemory/memories
  if (pathName === '/agentmemory/memories' && method === 'GET') {
    const lim = parsePositiveInt(parsedUrl.searchParams.get('limit'), 100);
    const offset = Math.max(0, parseInt(parsedUrl.searchParams.get('offset') || '0', 10) || 0);
    const typeParam = parsedUrl.searchParams.get('type') || '';
    const cols = 'id, session_id, content, type, concepts, files, project, timestamp, confidence, source, last_referenced_at, (embedding IS NOT NULL) AS has_embedding';
    const conds = [];
    const params = [];
    if (projectParam) { conds.push('project = ?'); params.push(projectParam); }
    if (typeParam) { conds.push('type = ?'); params.push(typeParam); }
    const whereClause = conds.length ? `WHERE ${conds.join(' AND ')} ` : '';
    const list = prepare(`SELECT ${cols} FROM memories ${whereClause}ORDER BY timestamp DESC LIMIT ? OFFSET ?`).all(...params, lim, offset);
    sendJson(200, list);
    return;
  }

  // PUT or PATCH /agentmemory/memories/:id (In-place update)
  const memMatch = pathName.match(/^\/agentmemory\/memories\/([^/]+)$/);
  if (memMatch && (method === 'PUT' || method === 'PATCH')) {
    const id = decodeURIComponent(memMatch[1]);
    const existing = prepare('SELECT * FROM memories WHERE id = ?').get(id);
    if (!existing) {
      sendJson(404, { error: `Memory not found: ${id}` });
      return;
    }
    const content = body.content !== undefined ? String(body.content) : existing.content;
    const type = body.type !== undefined ? String(body.type) : existing.type;
    const concepts = body.concepts !== undefined ? (Array.isArray(body.concepts) ? body.concepts.join(',') : String(body.concepts)) : existing.concepts;
    const files = body.files !== undefined ? (Array.isArray(body.files) ? body.files.join(',') : String(body.files)) : existing.files;

    let embeddingVec = decodeEmbedding(existing.embedding);
    let embeddingBlob = embeddingVec ? encodeEmbedding(embeddingVec) : null;
    if (body.content !== undefined && body.content !== existing.content) {
      const emb = await getEmbedding(content);
      embeddingVec = emb ? (emb instanceof Float32Array ? emb : new Float32Array(emb)) : null;
      embeddingBlob = embeddingVec ? encodeEmbedding(embeddingVec) : null;
    }

    prepare(`
      UPDATE memories
      SET content = ?, type = ?, concepts = ?, files = ?, embedding = ?
      WHERE id = ?
    `).run(content, type, concepts, files, embeddingBlob, id);

    if (embeddingVec) {
      vectorCache.set(id, { vec: embeddingVec, project: existing.project || '' });
    } else {
      vectorCache.delete(id);
    }

    try {
      prepare(`
        UPDATE memories_fts
        SET content = ?, concepts = ?, files = ?
        WHERE content_id = ?
      `).run(content, concepts, files, id);
    } catch (_) {}

    if (concepts) {
      indexConceptEdges(concepts, existing.project);
    }

    sendJson(200, { success: true, id, content, type, concepts, files });
    return;
  }

  // DELETE /agentmemory/memories/:id
  if (memMatch && method === 'DELETE') {
    const id = decodeURIComponent(memMatch[1]);
    const deleted = deleteMemory(id);
    sendJson(deleted ? 200 : 404, { success: deleted, id });
    return;
  }

  // GET /agentmemory/observations
  if (pathName === '/agentmemory/observations' && method === 'GET') {
    const lim = parsePositiveInt(parsedUrl.searchParams.get('limit'), 100);
    const offset = Math.max(0, parseInt(parsedUrl.searchParams.get('offset') || '0', 10) || 0);
    const list = projectParam
      ? prepare('SELECT o.* FROM observations o JOIN sessions s ON s.id = o.session_id WHERE s.project = ? ORDER BY o.timestamp DESC LIMIT ? OFFSET ?').all(projectParam, lim, offset)
      : prepare('SELECT * FROM observations ORDER BY timestamp DESC LIMIT ? OFFSET ?').all(lim, offset);
    sendJson(200, list);
    return;
  }

  // GET /agentmemory/sessions
  if (pathName === '/agentmemory/sessions' && method === 'GET') {
    sendJson(200, prepare('SELECT * FROM sessions ORDER BY started_at DESC').all());
    return;
  }

  // POST /agentmemory/session/start
  if (pathName === '/agentmemory/session/start' && method === 'POST') {
    const newId = crypto.randomUUID();
    const proj = body.project || defaultProject;
    const cwd = body.cwd || defaultCwd;
    const ts = new Date().toISOString();
    try {
      prepare('UPDATE sessions SET ended_at = ? WHERE project = ? AND cwd = ? AND ended_at IS NULL').run(ts, proj, cwd);
    } catch (_) {}
    prepare('INSERT INTO sessions (id, project, cwd, started_at) VALUES (?, ?, ?, ?)').run(newId, proj, cwd, ts);
    setCurrentSessionId(newId);
    sendJson(201, { sessionId: newId, project: proj, cwd });
    return;
  }

  // POST /agentmemory/session/end
  if (pathName === '/agentmemory/session/end' && method === 'POST') {
    const sid = resolveSessionId(body.session_id, body.project, body.cwd);
    const summary = body.summarize !== false ? await summarizeSession(sid) : null;
    const ts = new Date().toISOString();
    prepare('UPDATE sessions SET ended_at = ? WHERE id = ?').run(ts, sid);
    sendJson(200, { status: 'ended', sessionId: sid, summary_id: summary?.id || null });
    return;
  }

  // POST /agentmemory/hook <- auto-capture from agent lifecycle hooks
  if (pathName === '/agentmemory/hook' && method === 'POST') {
    if (!body.event) { sendJson(400, { error: "Missing 'event' field" }); return; }
    try {
      const result = await processHookEvent(body.event, body);
      sendJson(200, result);
    } catch (e) { sendJson(500, { error: e.message }); }
    return;
  }

  // POST /agentmemory/session/summarize
  if (pathName === '/agentmemory/session/summarize' && method === 'POST') {
    const sid = resolveSessionId(body.session_id, body.project, body.cwd);
    const summary = await summarizeSession(sid);
    sendJson(200, summary || { message: 'No memories to summarize' });
    return;
  }

  // POST /agentmemory/remember
  if (pathName === '/agentmemory/remember' && method === 'POST') {
    if (!body.content) { sendJson(400, { error: "Missing 'content'" }); return; }
    sendJson(201, await saveMemory(body.content, body.type, body.concepts, body.files, body.project, body.source));
    return;
  }

  // POST /agentmemory/ccr/store
  if (pathName === '/agentmemory/ccr/store' && method === 'POST') {
    if (!body.ref || !body.original) { sendJson(400, { error: "Missing 'ref' or 'original'" }); return; }
    sendJson(201, ccrStore(body.ref, body.original, body.ttl_seconds, body.source_tool));
    return;
  }

  // GET|POST /agentmemory/ccr/retrieve
  if (pathName === '/agentmemory/ccr/retrieve') {
    const refParam = parsedUrl.searchParams.get('ref') || body.ref || '';
    if (!refParam) { sendJson(400, { error: "Missing 'ref'" }); return; }
    const res = ccrRetrieve(refParam);
    sendJson(res.error ? 404 : 200, res);
    return;
  }

  // GET|POST /agentmemory/compression-safety
  if (pathName === '/agentmemory/compression-safety') {
    const idParam = parsedUrl.searchParams.get('id') || body.id || '';
    if (!idParam) { sendJson(400, { error: "Missing 'id'" }); return; }
    const res = getCompressionSafetyScore(idParam);
    sendJson(res.error ? 404 : 200, res);
    return;
  }

  // GET|POST /agentmemory/mine-failures
  if (pathName === '/agentmemory/mine-failures') {
    const projParam = parsedUrl.searchParams.get('project') || body.project || '';
    const limParam = parsePositiveInt(parsedUrl.searchParams.get('limit') || body.limit, 10);
    sendJson(200, mineFailures(projParam, limParam));
    return;
  }

  // POST /agentmemory/smart-search | /agentmemory/search
  if ((pathName === '/agentmemory/smart-search' || pathName === '/agentmemory/search') && method === 'POST') {
    if (!body.query) { sendJson(400, { error: "Missing 'query'" }); return; }
    sendJson(200, await searchMemories(body.query, body.limit || 5, body.project, body.token_budget || 0));
    return;
  }

  // GET|POST /agentmemory/lessons
  if (pathName === '/agentmemory/lessons') {
    if (method === 'POST') {
      if (!body.content) { sendJson(400, { error: "Missing 'content'" }); return; }
      sendJson(201, saveLesson(body.content, body.context, body.confidence, body.project, body.tags));
    } else {
      sendJson(200, prepare('SELECT * FROM lessons ORDER BY confidence DESC, updated_at DESC').all());
    }
    return;
  }

  // DELETE /agentmemory/lessons/:id
  const lessonDeleteMatch = pathName.match(/^\/agentmemory\/lessons\/([^/]+)$/);
  if (lessonDeleteMatch && method === 'DELETE') {
    const deleted = deleteLesson(parseInt(lessonDeleteMatch[1], 10));
    sendJson(deleted ? 200 : 404, { success: deleted, id: lessonDeleteMatch[1] });
    return;
  }

  // POST /agentmemory/lessons/search
  if (pathName === '/agentmemory/lessons/search' && method === 'POST') {
    if (!body.query) { sendJson(400, { error: "Missing 'query'" }); return; }
    sendJson(200, searchLessons(body.query, body.project, body.minConfidence || 0.0, body.limit || 5));
    return;
  }

  // GET /agentmemory/slots
  if ((pathName === '/agentmemory/slots' || pathName === '/agentmemory/slot') && method === 'GET') {
    const labelQuery = parsedUrl.searchParams.get('label');
    if (labelQuery) {
      const slot = getSlot(labelQuery);
      sendJson(200, slot ? [slot] : []);
      return;
    }
    sendJson(200, prepare('SELECT * FROM slots ORDER BY pinned DESC, label ASC').all());
    return;
  }

  // GET /agentmemory/slot/:label
  const slotMatch = pathName.match(/^\/agentmemory\/slot\/([^/]+)$/);
  if (slotMatch && method === 'GET') {
    const label = decodeURIComponent(slotMatch[1]);
    const slot = getSlot(label);
    if (slot) {
      sendJson(200, slot);
    } else {
      sendJson(404, { error: `Slot not found: ${label}` });
    }
    return;
  }

  // POST /agentmemory/slot/create
  if (pathName === '/agentmemory/slot/create' && method === 'POST') {
    if (!body.label) { sendJson(400, { error: "Missing 'label'" }); return; }
    try { sendJson(201, createSlot(body.label, body.content, body.sizeLimit, body.description, body.pinned, body.scope)); }
    catch (e) { sendJson(409, { error: e.message }); }
    return;
  }

  // POST /agentmemory/slot/replace
  if (pathName === '/agentmemory/slot/replace' && method === 'POST') {
    if (!body.label || body.content === undefined) { sendJson(400, { error: "Missing 'label' or 'content'" }); return; }
    try { sendJson(200, replaceSlot(body.label, body.content)); }
    catch (e) { sendJson(413, { error: e.message }); }
    return;
  }

  // POST /agentmemory/slot/append
  if (pathName === '/agentmemory/slot/append' && method === 'POST') {
    if (!body.label || !body.text) { sendJson(400, { error: "Missing 'label' or 'text'" }); return; }
    try { sendJson(200, appendSlot(body.label, body.text)); }
    catch (e) { sendJson(413, { error: e.message }); }
    return;
  }

  // DELETE /agentmemory/slot/:label
  if (slotMatch && method === 'DELETE') {
    const label = decodeURIComponent(slotMatch[1]);
    const deleted = deleteSlot(label);
    sendJson(deleted ? 200 : 404, { success: deleted, label });
    return;
  }

  // GET /agentmemory/context-pack
  if (pathName === '/agentmemory/context-pack' && method === 'GET') {
    const tb = parseInt(parsedUrl.searchParams.get('token_budget') || '1500', 10);
    sendJson(200, buildContextPack(projectParam, tb));
    return;
  }

  // GET /agentmemory/concepts - inspect the concept graph
  if (pathName === '/agentmemory/concepts' && method === 'GET') {
    const lim = parsePositiveInt(parsedUrl.searchParams.get('limit'), 50);
    const list = projectParam
      ? prepare('SELECT * FROM concept_edges WHERE project = ? ORDER BY weight DESC LIMIT ?').all(projectParam, lim)
      : prepare('SELECT * FROM concept_edges ORDER BY weight DESC LIMIT ?').all(lim);
    sendJson(200, list);
    return;
  }

  // POST /agentmemory/consolidate | POST /agentmemory/vacuum
  if ((pathName === '/agentmemory/consolidate' || pathName === '/agentmemory/vacuum') && method === 'POST') {
    sendJson(200, consolidateDatabase());
    return;
  }

  // POST /agentmemory/command/log
  if (pathName === '/agentmemory/command/log' && method === 'POST') {
    const { timestamp, project, command, input_t, output_t, saved_t, pct, exec_ms } = body;
    if (!project || !command || input_t === undefined || output_t === undefined) {
      sendJson(400, { error: 'Missing required command log fields' });
      return;
    }
    const stmt = prepare(`
      INSERT INTO command_logs (timestamp, project, command, input_t, output_t, saved_t, pct, exec_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(timestamp || new Date().toISOString(), project, command, input_t, output_t, saved_t, pct, exec_ms);
    sendJson(201, { success: true });
    return;
  }

  // GET /agentmemory/gain
  if (pathName === '/agentmemory/gain' && method === 'GET') {
    const totalRow = prepare(`
      SELECT 
        COUNT(*) as total_commands,
        SUM(input_t) as total_input_t,
        SUM(output_t) as total_output_t,
        SUM(saved_t) as total_saved_t,
        AVG(pct) as avg_pct
      FROM command_logs
    `).get();

    const recentLogs = prepare(`
      SELECT * FROM command_logs ORDER BY timestamp DESC LIMIT 50
    `).all();

    sendJson(200, {
      total_commands: totalRow.total_commands || 0,
      total_input_t: totalRow.total_input_t || 0,
      total_output_t: totalRow.total_output_t || 0,
      total_saved_t: totalRow.total_saved_t || 0,
      avg_pct: totalRow.avg_pct || 0.0,
      recent_logs: recentLogs,
    });
    return;
  }

  // DELETE /agentmemory/command/logs
  if (pathName === '/agentmemory/command/logs' && method === 'DELETE') {
    prepare('DELETE FROM command_logs').run();
    sendJson(200, { success: true });
    return;
  }

  // GET /agentmemory/command/history
  if (pathName === '/agentmemory/command/history' && method === 'GET') {
    const hours = parsePositiveInt(parsedUrl.searchParams.get('hours'), 24);
    const cutoff = new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
    const rows = prepare('SELECT * FROM command_logs WHERE timestamp >= ? ORDER BY timestamp DESC').all(cutoff);
    sendJson(200, { commands: rows });
    return;
  }

  sendJson(404, { error: `Endpoint '${pathName}' [${method}] not found in MemCore v${VERSION}` });
}

/** Create and return the configured Node HTTP server (unstarted). */
function createHttpServer() {
  return http.createServer((req, res) => {
    applyCorsHeaders(req, res);

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const sendJson = (status, obj) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };

    let parsedUrl;
    try {
      parsedUrl = new URL(req.url, 'http://localhost');
    } catch {
      sendJson(400, { error: 'Invalid URL' });
      return;
    }

    // Static dashboard
    if (req.method === 'GET' && ['/', '/viewer', '/viewer/'].includes(parsedUrl.pathname)) {
      const customHtml = path.join(MEMCORE_DIR, 'viewer.html');
      const htmlPath = fs.existsSync(customHtml) ? customHtml : path.join(ROOT_DIR, 'viewer.html');
      fs.readFile(htmlPath, 'utf8', (err, data) => {
        if (err) {
          res.writeHead(500);
          res.end(`viewer.html missing: ${err.message}`);
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(data);
      });
      return;
    }

    if (!req.url.startsWith('/agentmemory')) {
      sendJson(404, { error: 'Not Found' });
      return;
    }

    if (isProtectedRoute(parsedUrl.pathname, req.method) && !isAuthorizedRequest(req)) {
      sendJson(401, { error: 'Unauthorized' });
      return;
    }

    const maxBodyBytes = parsedUrl.pathname === '/agentmemory/import' ? IMPORT_MAX_BODY_BYTES : DEFAULT_MAX_BODY_BYTES;
    const chunks = [];
    let bodyBytes = 0;
    let bodyTooLarge = false;

    req.on('data', chunk => {
      if (bodyTooLarge) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bodyBytes += buf.length;
      if (bodyBytes > maxBodyBytes) {
        bodyTooLarge = true;
        chunks.length = 0;
        res.writeHead(413, { 'Content-Type': 'application/json', 'Connection': 'close' });
        res.end(JSON.stringify({ error: 'Request body too large' }), () => {
          if (!req.destroyed) req.destroy();
        });
        return;
      }
      chunks.push(buf);
    });
    req.on('end', async () => {
      if (bodyTooLarge) return;
      const rawBody = chunks.length > 0 ? Buffer.concat(chunks).toString('utf8') : '';
      let body = {};
      if (rawBody) {
        try { body = JSON.parse(rawBody); }
        catch { sendJson(400, { error: 'Invalid JSON body' }); return; }
        if (body === null || typeof body !== 'object') body = {};
      }
      try { await routeHttpRequest(req.url, req.method, body, sendJson); }
      catch (err) {
        console.error('[MemCore HTTP Error]', err);
        sendJson(500, { error: err.message });
      }
    });
  });
}

module.exports = {
  DEFAULT_MAX_BODY_BYTES,
  IMPORT_MAX_BODY_BYTES,
  LOOPBACK_ORIGIN_RE,
  isAllowedOrigin,
  isProtectedRoute,
  isAuthorizedRequest,
  applyCorsHeaders,
  routeHttpRequest,
  createHttpServer,
};
