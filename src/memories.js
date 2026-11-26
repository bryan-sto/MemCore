'use strict';

const crypto = require('crypto');
const { VERSION, defaultProject } = require('./config.js');
const { prepare, exec, withTransaction, resolveSessionId } = require('./db.js');
const {
  getEmbedding,
  encodeEmbedding,
  decodeEmbedding,
  vectorCache,
  replaceVectorCache,
} = require('./embeddings.js');
const { tokenise, indexConceptEdges, searchMemories } = require('./search.js');

const POLARITY_TOKENS = new Set([
  'not', 'never', 'no', 'none', 'always', 'only',
  'disable', 'disabled', 'enable', 'enabled', 'true', 'false',
  'allow', 'deny', 'prevent', 'avoid',
]);

/**
 * Save a memory, mirror to FTS5 + observations log, and index concept edges.
 */
async function saveMemory(content, type = 'observation', concepts = '', files = '', project = '', source = 'mcp', sessionId = null) {
  const normProject = project || defaultProject;
  const normSource = source || 'mcp';
  const normConcepts = Array.isArray(concepts) ? concepts.join(',') : (concepts || '');
  const normFiles = Array.isArray(files) ? files.join(',') : (files || '');

  const embedding = await getEmbedding(content);
  const embeddingVec = embedding ? (embedding instanceof Float32Array ? embedding : new Float32Array(embedding)) : null;
  const embeddingBlob = embeddingVec ? encodeEmbedding(embeddingVec) : null;

  const contentTokens = new Set((tokenise(content) || []).map(t => t.toLowerCase()).filter(t => POLARITY_TOKENS.has(t)));

  // 1. Dedup pass on ingestion (reinforce = false so candidates are not falsely boosted)
  try {
    const candidates = await searchMemories(content, 3, normProject, 0, embeddingVec, false);
    for (const cand of candidates) {
      const exactMatch = cand.type === type && cand.content.trim().toLowerCase() === content.trim().toLowerCase();

      let safeToMerge = exactMatch;
      if (!exactMatch && cand.type === type && (cand._cosine ?? 0) >= 0.98) {
        const candTokens = new Set((tokenise(cand.content) || []).map(t => t.toLowerCase()).filter(t => POLARITY_TOKENS.has(t)));
        const differsPolarity = [...contentTokens].some(t => !candTokens.has(t)) || [...candTokens].some(t => !contentTokens.has(t));
        if (!differsPolarity) {
          safeToMerge = true;
        }
      }

      if (safeToMerge) {
        const existingTags = new Set((cand.concepts || '').split(',').map(t => t.trim().toLowerCase()).filter(Boolean));
        const incomingTags = normConcepts.split(',').map(t => t.trim().toLowerCase()).filter(Boolean);
        const newlyAddedConcepts = [...new Set(incomingTags.filter(t => !existingTags.has(t)))];
        incomingTags.forEach(t => existingTags.add(t));
        const mergedConcepts = [...existingTags].join(',');

        const existingFiles = new Set((cand.files || '').split(',').map(f => f.trim().toLowerCase()).filter(Boolean));
        normFiles.split(',').map(f => f.trim().toLowerCase()).filter(Boolean).forEach(f => existingFiles.add(f));
        const mergedFiles = [...existingFiles].join(',');

        const ts = new Date().toISOString();
        const sid = resolveSessionId(sessionId, normProject);
        prepare(`
          UPDATE memories
          SET confidence = MIN(1.0, confidence + 0.1),
              concepts = ?,
              files = ?,
              source = ?,
              timestamp = ?,
              session_id = ?
          WHERE id = ?
        `).run(mergedConcepts, mergedFiles, normSource, ts, sid, cand.id);

        console.error(`[DB DEDUP] Merged memory duplicate on write. Existing ID: ${cand.id}. Score: ${cand.score}`);

        try {
          prepare(`
            UPDATE memories_fts
            SET content = ?, concepts = ?, files = ?
            WHERE content_id = ?
          `).run(cand.content, mergedConcepts, mergedFiles, cand.id);
        } catch (_) {}

        if (newlyAddedConcepts.length > 0 && existingTags.size >= 2) {
          const newlyAddedSet = new Set(newlyAddedConcepts);
          const mergedList = [...existingTags];
          const edgeProject = normProject || '';
          const stmt = prepare(`
            INSERT INTO concept_edges (concept_a, concept_b, weight, project)
            VALUES (?, ?, 1, ?)
            ON CONFLICT(concept_a, concept_b, project) DO UPDATE SET weight = weight + 1
          `);
          for (let i = 0; i < mergedList.length; i++) {
            for (let j = i + 1; j < mergedList.length; j++) {
              if (!newlyAddedSet.has(mergedList[i]) && !newlyAddedSet.has(mergedList[j])) continue;
              const [a, b] = [mergedList[i], mergedList[j]].sort();
              try {
                stmt.run(a, b, edgeProject);
              } catch (_) {}
            }
          }
        }

        return {
          id: cand.id,
          session_id: sid,
          content: cand.content,
          type: cand.type,
          concepts: mergedConcepts,
          files: mergedFiles,
          project: cand.project,
          timestamp: ts,
          confidence: Math.min(1.0, (cand.confidence ?? 1.0) + 0.1),
          source: normSource,
          has_embedding: Boolean(cand.has_embedding ?? embedding),
          merged: true,
        };
      }
    }
  } catch (dedupErr) {
    console.error('[DB DEDUP Error]', dedupErr.message);
  }

  // 2. Normal creation if not a duplicate
  const id = crypto.randomUUID();
  const ts = new Date().toISOString();
  const sid = resolveSessionId(sessionId, normProject);

  console.error(`[DB CREATE] saveMemory id=${id} type=${type} project=${normProject} concepts="${normConcepts}" content="${content.slice(0, 60)}"`);

  prepare(
    'INSERT INTO memories (id, session_id, content, type, concepts, files, project, timestamp, confidence, embedding, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1.0, ?, ?)'
  ).run(id, sid, content, type, normConcepts, normFiles, normProject, ts, embeddingBlob, normSource);

  if (embeddingVec) {
    vectorCache.set(id, { vec: embeddingVec, project: normProject });
  }

  try {
    prepare(
      'INSERT INTO memories_fts (content, concepts, files, content_id) VALUES (?, ?, ?, ?)'
    ).run(content, normConcepts, normFiles, id);
  } catch (_) {}

  prepare(
    'INSERT INTO observations (session_id, type, content, timestamp) VALUES (?, ?, ?, ?)'
  ).run(sid, type, content, ts);

  indexConceptEdges(normConcepts, normProject);

  return {
    id,
    session_id: sid,
    content,
    type,
    concepts: normConcepts,
    files: normFiles,
    project: normProject,
    timestamp: ts,
    confidence: 1.0,
    has_embedding: Boolean(embeddingVec),
    source: normSource,
  };
}

/** Delete a memory by ID. */
function deleteMemory(id) {
  console.error(`[DB DELETE] deleteMemory id=${id}`);
  const existing = prepare('SELECT id FROM memories WHERE id = ?').get(id);
  if (!existing) return false;
  prepare('DELETE FROM memories WHERE id = ?').run(id);
  try { prepare('DELETE FROM memories_fts WHERE content_id = ?').run(id); } catch (_) {}
  vectorCache.delete(id);
  return true;
}

/** Save or reinforce a lesson (UPSERT by content uniqueness). */
function saveLesson(content, context = '', confidence = 1.0, project = '', tags = '') {
  const ts = new Date().toISOString();
  const normProject = project || defaultProject;
  const normTags = Array.isArray(tags) ? tags.join(',') : (tags || '');
  const inc = Number(confidence) || 1.0;

  console.error(`[DB UPSERT] saveLesson project=${normProject} conf_inc=${inc} content="${content.slice(0, 60)}"`);

  try {
    prepare(
      'INSERT INTO lessons (content, context, confidence, project, tags, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(content, context || '', inc, normProject, normTags, ts);
    const id = prepare('SELECT last_insert_rowid() as id').get().id;
    try { prepare('INSERT INTO lessons_fts (content, context, content_id) VALUES (?, ?, ?)').run(content, context || '', String(id)); } catch (_) {}
    console.error(`[DB CREATE] lesson id=${id}`);
    return { id, content, context: context || '', confidence: inc, project: normProject, tags: normTags, updated_at: ts };
  } catch (err) {
    if (err.message.includes('UNIQUE constraint failed')) {
      prepare(`
        UPDATE lessons 
        SET confidence = confidence + ?, 
            context = CASE WHEN ? != '' THEN ? ELSE context END, 
            tags = CASE WHEN ? != '' THEN ? ELSE tags END, 
            updated_at = ? 
        WHERE content = ?
      `).run(inc, context || '', context || '', normTags, normTags, ts, content);
      const updated = prepare('SELECT * FROM lessons WHERE content = ?').get(content);
      try {
        prepare('UPDATE lessons_fts SET context = ? WHERE content_id = ?').run(updated.context || '', String(updated.id));
      } catch (_) {}
      console.error(`[DB UPDATE] lesson reinforced. confidence=${updated.confidence}`);
      return updated;
    }
    throw err;
  }
}

/** Delete a lesson by ID. */
function deleteLesson(id) {
  const row = prepare('SELECT id FROM lessons WHERE id = ?').get(id);
  if (!row) return false;
  prepare('DELETE FROM lessons WHERE id = ?').run(id);
  try { prepare('DELETE FROM lessons_fts WHERE content_id = ?').run(String(id)); } catch (_) {}
  return true;
}

/** Upsert slot content. Enforces size_limit. */
function replaceSlot(label, content) {
  const ts = new Date().toISOString();
  const existing = prepare('SELECT size_limit FROM slots WHERE label = ?').get(label);
  const limit = existing ? existing.size_limit : 1048576;
  const contentStr = typeof content === 'string' ? content : JSON.stringify(content);
  if (Buffer.byteLength(contentStr, 'utf8') > limit) {
    throw new Error(`Slot "${label}" content (${Buffer.byteLength(contentStr, 'utf8')}B) exceeds size_limit (${limit}B).`);
  }
  prepare(`
    INSERT INTO slots (label, content, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(label) DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at
  `).run(label, contentStr, ts);
  return prepare('SELECT * FROM slots WHERE label = ?').get(label);
}

/** Append text to a slot. Enforces size_limit. */
function appendSlot(label, text) {
  const ts = new Date().toISOString();
  const existing = prepare('SELECT content, size_limit FROM slots WHERE label = ?').get(label);
  const existingContent = (existing && existing.content != null) ? existing.content : '';
  const textStr = typeof text === 'string' ? text : String(text);
  const newContent = existingContent + textStr;
  const limit = existing ? existing.size_limit : 1048576;
  if (Buffer.byteLength(newContent, 'utf8') > limit) {
    throw new Error(`Slot "${label}" would exceed size_limit (${limit}B) after append.`);
  }
  prepare(`
    INSERT INTO slots (label, content, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(label) DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at
  `).run(label, newContent, ts);
  return prepare('SELECT * FROM slots WHERE label = ?').get(label);
}

/** Get a slot by label. Returns slot object or null. */
function getSlot(label) {
  return prepare('SELECT * FROM slots WHERE label = ?').get(label) || null;
}

/** Create a slot. Throws if label already exists. */
function createSlot(label, content = '', sizeLimit = 1048576, description = '', pinned = false, scope = 'global') {
  const ts = new Date().toISOString();
  prepare(
    'INSERT INTO slots (label, content, size_limit, description, pinned, scope, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run(label, content, sizeLimit, description, pinned ? 1 : 0, scope, ts);
  return prepare('SELECT * FROM slots WHERE label = ?').get(label);
}

/** Delete a slot by label. */
function deleteSlot(label) {
  const existing = prepare('SELECT label FROM slots WHERE label = ?').get(label);
  if (!existing) return false;
  prepare('DELETE FROM slots WHERE label = ?').run(label);
  return true;
}

/**
 * Auto-summarize a session.
 *
 * Extracts the top concepts and key memory snippets from the given session and saves
 * a compact session_summary memory. Runs without an LLM - purely extractive.
 *
 * @param {string} [sessionId] - The session to summarize. Defaults to resolved active session.
 * @returns {Promise<object|null>} The saved summary memory, or null if no memories exist.
 */
async function summarizeSession(sessionId) {
  const sid = resolveSessionId(sessionId);
  console.error(`[AUTO-SUMMARIZE] Summarizing session ${sid}`);

  const memories = prepare(
    "SELECT content, concepts, type, timestamp FROM memories WHERE session_id = ? AND type != 'session_summary' ORDER BY timestamp ASC"
  ).all(sid);

  if (memories.length === 0) {
    console.error('[AUTO-SUMMARIZE] No memories to summarize.');
    return null;
  }

  const conceptFreq = {};
  memories.forEach(m => {
    (m.concepts || '').split(',').forEach(c => {
      c = c.trim().toLowerCase();
      if (c) conceptFreq[c] = (conceptFreq[c] || 0) + 1;
    });
  });

  const topConcepts = Object.entries(conceptFreq)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([k]) => k);

  const typeCounts = {};
  memories.forEach(m => { typeCounts[m.type] = (typeCounts[m.type] || 0) + 1; });
  const typeStr = Object.entries(typeCounts).map(([t, c]) => `${c} ${t}`).join(', ');

  const keySnippets = memories
    .slice(-5)
    .map(m => m.content.replace(/\s+/g, ' ').slice(0, 120).trim())
    .filter(Boolean);

  const project = prepare('SELECT project FROM sessions WHERE id = ?').get(sid)?.project || defaultProject;
  const date = new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });

  const summaryContent =
    `[session_summary][${date}][${project}] ` +
    `${memories.length} memories (${typeStr}). ` +
    `Top concepts: ${topConcepts.join(', ') || 'general'}. ` +
    `Recent work: ${keySnippets.join(' | ')}`;

  console.error(`[AUTO-SUMMARIZE] Saving summary: "${summaryContent.slice(0, 80)}..."`);

  return await saveMemory(
    summaryContent,
    'session_summary',
    topConcepts.join(','),
    '',
    project,
    'system',
    sid
  );
}

/** Export full DB as a single JSON snapshot. Note: ccr_cache is excluded intentionally as it is transient/short-lived by design. */
function exportAll() {
  const rawMemories = prepare('SELECT * FROM memories ORDER BY timestamp DESC').all();
  const memories = rawMemories.map(m => {
    if (m.embedding == null || typeof m.embedding === 'string') {
      return m;
    }
    const decoded = decodeEmbedding(m.embedding);
    return {
      ...m,
      embedding: decoded ? JSON.stringify(Array.from(decoded)) : null,
    };
  });
  return {
    exported_at: new Date().toISOString(),
    version: VERSION,
    sessions: prepare('SELECT * FROM sessions ORDER BY started_at DESC').all(),
    memories,
    observations: prepare('SELECT * FROM observations ORDER BY timestamp DESC').all(),
    lessons: prepare('SELECT * FROM lessons ORDER BY updated_at DESC').all(),
    slots: prepare('SELECT * FROM slots ORDER BY label ASC').all(),
    concept_edges: prepare('SELECT * FROM concept_edges ORDER BY weight DESC').all(),
    command_logs: prepare('SELECT * FROM command_logs ORDER BY timestamp DESC').all(),
  };
}

/**
 * Build a structured markdown context-pack for agent priming.
 * @param {string} [project]
 * @param {number} [tokenBudget]
 * @returns {object}
 */
function buildContextPack(project = '', tokenBudget = 1500) {
  const normProject = project || defaultProject;
  const budgetTokens = (tokenBudget && tokenBudget > 0) ? tokenBudget : 1500;
  const maxChars = budgetTokens * 4;

  const sections = [];

  const activeGoalSlot = prepare("SELECT label, content FROM slots WHERE label = 'ACTIVE_GOALS'").get();
  const pinnedSlots = prepare("SELECT label, content FROM slots WHERE pinned = 1 AND label != 'ACTIVE_GOALS'").all();

  const slotBlocks = [];
  if (activeGoalSlot && activeGoalSlot.content && activeGoalSlot.content.trim()) {
    slotBlocks.push(`#### ACTIVE_GOALS\n${activeGoalSlot.content.trim()}`);
  }
  for (const ps of pinnedSlots) {
    if (ps.content && ps.content.trim()) {
      slotBlocks.push(`#### ${ps.label}\n${ps.content.trim()}`);
    }
  }
  if (slotBlocks.length > 0) {
    sections.push(`### Active Goals & Slots\n${slotBlocks.join('\n\n')}`);
  }

  const lastSummary = prepare(
    "SELECT content, timestamp FROM memories WHERE project = ? AND type = 'session_summary' ORDER BY timestamp DESC LIMIT 1"
  ).get(normProject);
  if (lastSummary && lastSummary.content) {
    sections.push(`### Last Session Summary\n${lastSummary.content.trim()}`);
  }

  const conventions = prepare(
    "SELECT type, content, confidence FROM memories WHERE project = ? AND type IN ('convention', 'arch', 'decision') ORDER BY confidence DESC, timestamp DESC LIMIT 5"
  ).all(normProject);
  if (conventions.length > 0) {
    const convItems = conventions.map(c => `- [${c.type}] ${c.content.trim().replace(/\s+/g, ' ')}`);
    sections.push(`### Architecture & Conventions\n${convItems.join('\n')}`);
  }

  const lessons = prepare(
    'SELECT content, confidence FROM lessons WHERE project = ? ORDER BY confidence DESC, updated_at DESC LIMIT 5'
  ).all(normProject);
  if (lessons.length > 0) {
    const lessonItems = lessons.map(l => `- (confidence: ${(l.confidence ?? 1.0).toFixed(1)}) ${l.content.trim().replace(/\s+/g, ' ')}`);
    sections.push(`### Learned Best Practices\n${lessonItems.join('\n')}`);
  }

  let fullMarkdown = sections.join('\n\n');
  if (fullMarkdown.length > maxChars) {
    fullMarkdown = fullMarkdown.slice(0, maxChars - 30) + '\n... [truncated to budget]';
  }

  return {
    project: normProject,
    token_budget: budgetTokens,
    estimated_tokens: Math.ceil(fullMarkdown.length / 4),
    context_pack: fullMarkdown,
  };
}

/** Import full DB from a JSON snapshot inside an ACID transaction. */
async function importAll(data) {
  if (!data || typeof data !== 'object') throw new Error('Invalid backup data format.');

  const pendingVectors = withTransaction((conn) => {
    conn.exec('DELETE FROM sessions;');
    conn.exec('DELETE FROM memories;');
    conn.exec('DELETE FROM observations;');
    conn.exec('DELETE FROM lessons;');
    conn.exec('DELETE FROM slots;');
    conn.exec('DELETE FROM concept_edges;');
    conn.exec('DELETE FROM command_logs;');

    try {
      conn.exec('DELETE FROM memories_fts;');
      conn.exec('DELETE FROM lessons_fts;');
    } catch (_) {}

    const insertSession = prepare('INSERT INTO sessions (id, project, cwd, started_at, ended_at) VALUES (?, ?, ?, ?, ?)');
    const insertMemory = prepare('INSERT INTO memories (id, session_id, content, type, concepts, files, project, timestamp, confidence, embedding, source, last_referenced_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    const insertObs = prepare('INSERT INTO observations (id, session_id, type, content, timestamp) VALUES (?, ?, ?, ?, ?)');
    const insertLesson = prepare('INSERT INTO lessons (id, content, context, confidence, project, tags, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
    const insertSlot = prepare('INSERT INTO slots (label, content, size_limit, description, pinned, scope, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
    const insertEdge = prepare('INSERT INTO concept_edges (concept_a, concept_b, weight, project) VALUES (?, ?, ?, ?)');
    const insertCmd = prepare('INSERT INTO command_logs (timestamp, project, command, input_t, output_t, saved_t, pct, exec_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');

    let insertMemoryFts = null;
    let insertLessonFts = null;
    try { insertMemoryFts = prepare('INSERT INTO memories_fts (content, concepts, files, content_id) VALUES (?, ?, ?, ?)'); } catch (_) {}
    try { insertLessonFts = prepare('INSERT INTO lessons_fts (content, context, content_id) VALUES (?, ?, ?)'); } catch (_) {}

    if (Array.isArray(data.sessions)) {
      for (const s of data.sessions) {
        insertSession.run(s.id, s.project, s.cwd, s.started_at, s.ended_at);
      }
    }

    const collectedVectors = [];
    if (Array.isArray(data.memories)) {
      for (const m of data.memories) {
        const decodedVec = decodeEmbedding(m.embedding);
        const embBlob = decodedVec ? encodeEmbedding(decodedVec) : null;
        insertMemory.run(m.id, m.session_id, m.content, m.type, m.concepts, m.files, m.project, m.timestamp, m.confidence ?? 1.0, embBlob, m.source ?? 'mcp', m.last_referenced_at ?? null);
        if (decodedVec) {
          collectedVectors.push([m.id, { vec: decodedVec, project: m.project || '' }]);
        }
        if (insertMemoryFts) {
          try {
            insertMemoryFts.run(m.content, m.concepts || '', m.files || '', m.id);
          } catch (_) {}
        }
      }
    }

    if (Array.isArray(data.observations)) {
      for (const o of data.observations) {
        insertObs.run(o.id, o.session_id, o.type, o.content, o.timestamp);
      }
    }

    if (Array.isArray(data.lessons)) {
      for (const l of data.lessons) {
        insertLesson.run(l.id, l.content, l.context, l.confidence ?? 1.0, l.project, l.tags, l.updated_at);
        if (insertLessonFts) {
          try {
            insertLessonFts.run(l.content, l.context || '', String(l.id));
          } catch (_) {}
        }
      }
    }

    if (Array.isArray(data.slots)) {
      for (const s of data.slots) {
        insertSlot.run(s.label, s.content, s.size_limit ?? 1048576, s.description, s.pinned ?? 0, s.scope ?? 'global', s.updated_at);
      }
    }

    if (Array.isArray(data.concept_edges)) {
      for (const e of data.concept_edges) {
        insertEdge.run(e.concept_a, e.concept_b, e.weight ?? 1, e.project || '');
      }
    }

    if (Array.isArray(data.command_logs)) {
      for (const c of data.command_logs) {
        insertCmd.run(c.timestamp, c.project, c.command, c.input_t, c.output_t, c.saved_t, c.pct, c.exec_ms);
      }
    }

    return collectedVectors;
  });

  replaceVectorCache(pendingVectors);
}

/**
 * Consolidate and decay memory database, prune expired cache/logs/edges, and vacuum.
 */
function consolidateDatabase() {
  console.error('[DB CONSOLIDATE] Starting consolidation and decay.');
  const result = withTransaction(() => {
    const memories = prepare('SELECT id, type, confidence FROM memories').all();
    const delMemoryStmt = prepare('DELETE FROM memories WHERE id = ?');
    let delMemoryFtsStmt = null;
    try { delMemoryFtsStmt = prepare('DELETE FROM memories_fts WHERE content_id = ?'); } catch (_) {}
    const updateMemoryConf = prepare('UPDATE memories SET confidence = ? WHERE id = ?');
    let memoriesDecayed = 0;
    let memoriesPruned = 0;
    const prunedMemoryIds = [];

    for (const m of memories) {
      const currentConf = m.confidence ?? 1.0;
      let multiplier = 0.90;

      const isDurable = ['arch', 'decision', 'convention', 'session_summary'].includes(m.type);
      const floor = isDurable ? 0.50 : 0.0;

      if (m.type === 'hook_observation' || m.type === 'user_prompt') {
        multiplier = 0.85;
      } else if (m.type === 'env' || m.type === 'bug') {
        multiplier = 0.95;
      } else if (isDurable) {
        multiplier = 0.98;
      }

      const newConf = Math.max(floor, Number((currentConf * multiplier).toFixed(4)));

      if (newConf < 0.20 && !isDurable) {
        delMemoryStmt.run(m.id);
        if (delMemoryFtsStmt) {
          try { delMemoryFtsStmt.run(m.id); } catch (_) {}
        }
        prunedMemoryIds.push(m.id);
        memoriesPruned++;
      } else {
        updateMemoryConf.run(newConf, m.id);
        memoriesDecayed++;
      }
    }

    const lessons = prepare('SELECT id, confidence FROM lessons').all();
    const delLessonStmt = prepare('DELETE FROM lessons WHERE id = ?');
    let delLessonFtsStmt = null;
    try { delLessonFtsStmt = prepare('DELETE FROM lessons_fts WHERE content_id = ?'); } catch (_) {}
    const updateLessonConf = prepare('UPDATE lessons SET confidence = ? WHERE id = ?');
    let lessonsDecayed = 0;
    let lessonsPruned = 0;

    for (const l of lessons) {
      const currentConf = l.confidence ?? 1.0;
      const lessonFloor = currentConf >= 2.0 ? 0.50 : 0.0;
      const newConf = Math.max(lessonFloor, Number((currentConf * 0.90).toFixed(4)));

      if (newConf < 0.30 && currentConf < 2.0) {
        delLessonStmt.run(l.id);
        if (delLessonFtsStmt) {
          try { delLessonFtsStmt.run(String(l.id)); } catch (_) {}
        }
        lessonsPruned++;
      } else {
        updateLessonConf.run(newConf, l.id);
        lessonsDecayed++;
      }
    }

    const nowSec = Date.now() / 1000;
    const ccrPruned = prepare('DELETE FROM ccr_cache WHERE (created_at + ttl_seconds) < ?').run(nowSec).changes;

    try {
      const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
      prepare('DELETE FROM command_logs WHERE timestamp < ?').run(thirtyDaysAgo);
      const countRow = prepare('SELECT count(*) as c FROM command_logs').get();
      if (countRow && countRow.c > 5000) {
        prepare('DELETE FROM command_logs WHERE id IN (SELECT id FROM command_logs ORDER BY timestamp ASC LIMIT ?)').run(countRow.c - 5000);
      }
    } catch (_) {}

    try {
      const obsCount = prepare('SELECT count(*) as c FROM observations').get();
      if (obsCount && obsCount.c > 2000) {
        const excess = obsCount.c - 2000;
        prepare('DELETE FROM observations WHERE id IN (SELECT id FROM observations ORDER BY timestamp ASC LIMIT ?)').run(excess);
      }
    } catch (_) {}

    let edgesPruned = 0;
    try {
      const allMemories = prepare('SELECT concepts FROM memories WHERE concepts IS NOT NULL').all();
      const activeConcepts = new Set();
      for (const m of allMemories) {
        (m.concepts || '').split(',').forEach(c => {
          const trimmed = c.trim().toLowerCase();
          if (trimmed) activeConcepts.add(trimmed);
        });
      }
      const edges = prepare('SELECT concept_a, concept_b, project FROM concept_edges').all();
      const delEdge = prepare('DELETE FROM concept_edges WHERE concept_a = ? AND concept_b = ? AND project IS ?');
      for (const e of edges) {
        if (!activeConcepts.has(e.concept_a.toLowerCase()) || !activeConcepts.has(e.concept_b.toLowerCase())) {
          const res = delEdge.run(e.concept_a, e.concept_b, e.project);
          if (res.changes > 0) edgesPruned += res.changes;
        }
      }
    } catch (err) {
      console.error('[CONSOLIDATE EDGES ERROR]', err.message);
    }

    return {
      prunedMemoryIds,
      stats: {
        memories_decayed: memoriesDecayed,
        memories_pruned: memoriesPruned,
        lessons_decayed: lessonsDecayed,
        lessons_pruned: lessonsPruned,
        ccr_pruned: ccrPruned,
        edges_pruned: edgesPruned,
      },
    };
  });

  for (const prunedId of result.prunedMemoryIds) {
    vectorCache.delete(prunedId);
  }

  // Compact database (must run outside active transaction)
  exec('PRAGMA incremental_vacuum(100);');

  const s = result.stats;
  console.error(
    `[DB CONSOLIDATE] Done. Memories decayed: ${s.memories_decayed}, pruned: ${s.memories_pruned}. ` +
    `Lessons decayed: ${s.lessons_decayed}, pruned: ${s.lessons_pruned}. CCR pruned: ${s.ccr_pruned}. Edges pruned: ${s.edges_pruned}.`
  );

  return {
    status: 'ok',
    message: 'Consolidation and decay completed.',
    stats: s,
  };
}

/** Store a raw payload in the CCR cache. */
function ccrStore(ref, original, ttlSeconds = 86400, sourceTool = '') {
  const ts = Date.now() / 1000;
  const ttl = Number(ttlSeconds) || 86400;
  prepare(`
    INSERT OR REPLACE INTO ccr_cache (ref, original, created_at, ttl_seconds, source_tool, last_referenced_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(ref, original, ts, ttl, sourceTool || null, ts);
  return { success: true, ref };
}

/** Retrieve a raw payload from the CCR cache by reference key. */
function ccrRetrieve(ref) {
  const row = prepare('SELECT * FROM ccr_cache WHERE ref = ?').get(ref);
  if (!row) return { error: `Reference '${ref}' not found.` };

  const now = Date.now() / 1000;
  if (row.created_at + row.ttl_seconds < now) {
    prepare('DELETE FROM ccr_cache WHERE ref = ?').run(ref);
    return { error: `Reference '${ref}' has expired.` };
  }

  try {
    prepare('UPDATE ccr_cache SET last_referenced_at = ? WHERE ref = ?').run(now, ref);
  } catch (_) {}

  return { ref: row.ref, original: row.original, source_tool: row.source_tool, created_at: row.created_at };
}

/** Calculate the recency-weighted compression safety score of a memory or cache key. */
function getCompressionSafetyScore(itemId) {
  let row = prepare('SELECT timestamp, last_referenced_at, confidence FROM memories WHERE id = ?').get(itemId);
  if (row) {
    const lastRef = row.last_referenced_at || row.timestamp;
    const ageMs = Date.now() - new Date(lastRef).getTime();
    const ageMinutes = ageMs / (1000 * 60);

    let recencyWeight = 0.1;
    if (ageMinutes <= 15) {
      recencyWeight = 1.0;
    } else if (ageMinutes <= 120) {
      recencyWeight = 1.0 - ((ageMinutes - 15) / 105) * 0.5;
    } else if (ageMinutes <= 1440) {
      recencyWeight = 0.5 - ((ageMinutes - 120) / 1320) * 0.4;
    }

    const confidence = row.confidence ?? 1.0;
    const finalScore = recencyWeight * confidence;

    return {
      type: 'memory',
      id: itemId,
      last_referenced_at: lastRef,
      age_minutes: ageMinutes,
      confidence: confidence,
      score: Number(finalScore.toFixed(4)),
      is_hot: finalScore >= 0.5,
    };
  }

  row = prepare('SELECT created_at, last_referenced_at FROM ccr_cache WHERE ref = ?').get(itemId);
  if (row) {
    const lastRefTime = row.last_referenced_at || row.created_at;
    const now = Date.now() / 1000;
    const ageMinutes = (now - lastRefTime) / 60;

    let recencyWeight = 0.1;
    if (ageMinutes <= 5) {
      recencyWeight = 1.0;
    } else if (ageMinutes <= 60) {
      recencyWeight = 1.0 - ((ageMinutes - 5) / 55) * 0.9;
    }

    return {
      type: 'ccr_cache',
      ref: itemId,
      last_referenced_at: new Date(lastRefTime * 1000).toISOString(),
      age_minutes: ageMinutes,
      score: Number(recencyWeight.toFixed(4)),
      is_hot: recencyWeight >= 0.5,
    };
  }

  return { error: `Item/Reference '${itemId}' not found.` };
}

/** Group and retrieve recent tool errors/failures for pattern mining. */
function mineFailures(project = '', limit = 10) {
  const normProject = project || '';
  const searchTerms = ['%error%', '%failed%', '%exception%', '%rejected%', '%timeout%', '%exit code%'];
  const clauses = searchTerms.map(() => 'content LIKE ?').join(' OR ');

  const params = [...searchTerms];
  let sql = `SELECT * FROM memories WHERE (${clauses})`;
  if (normProject) {
    sql += ' AND project = ?';
    params.push(normProject);
  }
  sql += ' ORDER BY timestamp DESC LIMIT ?';
  params.push(Number(limit) || 10);

  const failures = prepare(sql).all(...params);

  return failures.map(f => ({
    id: f.id,
    timestamp: f.timestamp,
    type: f.type,
    concepts: f.concepts,
    content: f.content,
    project: f.project,
    source: f.source,
  }));
}

module.exports = {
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
};
