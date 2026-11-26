'use strict';

const { prepare } = require('./db.js');
const {
  getEmbedding,
  ensureVectorCache,
  vectorCache,
  decodeEmbedding,
  cosineSimilarity,
} = require('./embeddings.js');

/** Extract alphabetic/numeric tokens from a query string. */
function tokenise(query) {
  return (query || '').match(/[a-zA-Z0-9\u00C0-\u017F]+/g) || [];
}

/** Build an FTS5 OR-joined prefix query with safely quoted tokens. */
function buildFtsQuery(rawTokens) {
  return rawTokens.map(t => '"' + t.replace(/"/g, '""') + '"*').join(' OR ');
}

/**
 * BM25 re-ranker (pure JS, no external dependencies).
 *
 * Re-scores an array of candidate memory/lesson objects against the query tokens.
 * Parameters k1=1.5, b=0.75 are the widely-accepted defaults from the original paper.
 *
 * @param {object[]} candidates - Array of rows with at least a `content` field.
 * @param {string[]} tokens     - Tokenised query terms.
 * @param {string}   textField  - Field name to score against (default 'content').
 * @returns {object[]} Candidates sorted by BM25 score descending, each with `_bm25` attached.
 */
function bm25Rank(candidates, tokens, textField = 'content') {
  if (!candidates.length || !tokens.length) return candidates;

  const N = candidates.length;
  let totalLen = 0;
  const docStats = candidates.map(c => {
    const docTokens = tokenise(c[textField] || '');
    totalLen += docTokens.length;
    const tfMap = new Map();
    for (const dt of docTokens) {
      const tl = dt.toLowerCase();
      tfMap.set(tl, (tfMap.get(tl) || 0) + 1);
    }
    return { len: docTokens.length, tfMap };
  });
  const avgDocLen = Math.max(1, totalLen / N);

  const uniqueTokens = [...new Set(tokens.map(t => t.toLowerCase()))];
  const df = new Map();
  for (const tl of uniqueTokens) {
    let count = 0;
    for (const stat of docStats) {
      if (stat.tfMap.has(tl)) count++;
    }
    df.set(tl, count);
  }

  const k1 = 1.5;
  const b = 0.75;
  const scored = candidates.map((doc, i) => {
    const { len: docLen, tfMap } = docStats[i];
    let score = 0;

    for (const t of tokens) {
      const tl = t.toLowerCase();
      const tf = tfMap.get(tl) || 0;
      if (tf === 0) continue;
      const dfVal = df.get(tl) || 0;
      const idf = Math.log((N - dfVal + 0.5) / (dfVal + 0.5) + 1);
      score += idf * (tf * (k1 + 1)) / (tf + k1 * (1 - b + b * docLen / avgDocLen));
    }

    const conceptsLower = (doc.concepts || '').toLowerCase();
    const tagsLower = (doc.tags || '').toLowerCase();
    const filesLower = (doc.files || '').toLowerCase();
    for (const t of tokens) {
      const tl = t.toLowerCase();
      if (conceptsLower.includes(tl) || tagsLower.includes(tl)) {
        score += 0.5;
      }
      if (filesLower.includes(tl)) {
        score += 0.3;
      }
    }

    return { ...doc, _bm25: score };
  });

  return scored.sort((a, b) => b._bm25 - a._bm25);
}

/**
 * Concept-graph expansion: given query tokens, find related concepts that frequently
 * co-occur in existing memories. Returns expanded token set (original + related).
 *
 * This bridges synonym gaps - e.g. searching "database performance" will also find
 * memories tagged with "sql", "index", "query" if those concepts co-occur.
 */
function expandQueryConcepts(tokens, project = '', limit = 6) {
  if (!tokens.length) return tokens;
  const normProject = project || '';
  const expanded = new Set(tokens.map(t => t.toLowerCase()));

  try {
    const stmt = normProject
      ? prepare(`
          SELECT concept_b AS c, weight FROM concept_edges WHERE concept_a = ? AND project = ?
          UNION ALL
          SELECT concept_a AS c, weight FROM concept_edges WHERE concept_b = ? AND project = ?
          ORDER BY weight DESC LIMIT ?
        `)
      : prepare(`
          SELECT concept_b AS c, weight FROM concept_edges WHERE concept_a = ?
          UNION ALL
          SELECT concept_a AS c, weight FROM concept_edges WHERE concept_b = ?
          ORDER BY weight DESC LIMIT ?
        `);
    for (const t of tokens) {
      const lc = t.toLowerCase();
      const rows = normProject
        ? stmt.all(lc, normProject, lc, normProject, limit)
        : stmt.all(lc, lc, limit);
      rows.forEach(r => expanded.add(r.c));
    }
  } catch (_) {}

  return [...expanded];
}

/**
 * Update concept_edges when a memory is saved.
 * For every pair of concepts in the memory, increment their edge weight.
 */
function indexConceptEdges(conceptsStr, project) {
  const concepts = [...new Set((conceptsStr || '')
    .split(',')
    .map(c => c.trim().toLowerCase())
    .filter(Boolean))];

  if (concepts.length < 2) return;
  const normProject = project || '';
  const stmt = prepare(`
    INSERT INTO concept_edges (concept_a, concept_b, weight, project)
    VALUES (?, ?, 1, ?)
    ON CONFLICT(concept_a, concept_b, project) DO UPDATE SET weight = weight + 1
  `);

  for (let i = 0; i < concepts.length; i++) {
    for (let j = i + 1; j < concepts.length; j++) {
      if (concepts[i] === concepts[j]) continue;
      const [a, b] = [concepts[i], concepts[j]].sort();
      try {
        stmt.run(a, b, normProject);
      } catch (_) {}
    }
  }
}

/**
 * Hybrid search: FTS5 -> LIKE fallback -> Semantic Vector Cosine Similarity -> BM25 re-rank.
 */
async function searchMemories(query, limit = 5, project = '', tokenBudget = 0, queryEmbedding = null, reinforce = true) {
  const normProject = project || '';
  const rawTokens = tokenise(query);
  const tokens = expandQueryConcepts(rawTokens, normProject);
  console.error(`[DB READ] searchMemories query="${query}" expanded=[${tokens.join(',')}] project="${normProject}"`);

  const rawQueryVec = queryEmbedding || await getEmbedding(query);
  const queryVec = rawQueryVec ? (rawQueryVec instanceof Float32Array ? rawQueryVec : new Float32Array(rawQueryVec)) : null;

  let results = [];

  try {
    const ftsQ = buildFtsQuery(rawTokens);
    if (ftsQ) {
      results = normProject
        ? prepare('SELECT m.* FROM memories_fts f JOIN memories m ON m.id = f.content_id WHERE memories_fts MATCH ? AND m.project = ? ORDER BY f.rank LIMIT ?').all(ftsQ, normProject, limit * 3)
        : prepare('SELECT m.* FROM memories_fts f JOIN memories m ON m.id = f.content_id WHERE memories_fts MATCH ? ORDER BY f.rank LIMIT ?').all(ftsQ, limit * 3);
    }
  } catch (_) {}

  if (results.length === 0 && tokens.length > 0) {
    const clauses = tokens.map(() => '(content LIKE ? OR concepts LIKE ? OR files LIKE ?)').join(' OR ');
    const params = [];
    tokens.forEach(t => { const p = `%${t}%`; params.push(p, p, p); });
    if (normProject) params.push(normProject);
    params.push(limit * 3);
    results = prepare(`
      SELECT * FROM memories WHERE (${clauses}) ${normProject ? 'AND project = ?' : ''} ORDER BY timestamp DESC LIMIT ?
    `).all(...params);
  }

  const seen = new Set(results.map(r => r.id));

  const vectorScoreMap = new Map();
  if (queryVec) {
    ensureVectorCache();
    const semanticMatches = [];
    for (const [id, entry] of vectorCache.entries()) {
      if (normProject && entry.project !== normProject) continue;
      const sim = cosineSimilarity(queryVec, entry.vec);
      vectorScoreMap.set(id, sim);
      if (sim >= 0.25 && !seen.has(id)) {
        semanticMatches.push({ id, sim });
      }
    }
    semanticMatches.sort((a, b) => b.sim - a.sim);
    const topSemantic = semanticMatches.slice(0, Math.max(limit * 3, 20));
    if (topSemantic.length > 0) {
      const fetchMemStmt = prepare('SELECT * FROM memories WHERE id = ?');
      for (const m of topSemantic) {
        const row = fetchMemStmt.get(m.id);
        if (row && !seen.has(row.id)) {
          results.push(row);
          seen.add(row.id);
        }
      }
    }
  }

  if (results.length < limit * 2) {
    const recentParams = [];
    if (normProject) recentParams.push(normProject);
    recentParams.push(100);
    const recent = prepare(`
      SELECT * FROM memories WHERE 1=1 ${normProject ? 'AND project = ?' : ''} ORDER BY timestamp DESC LIMIT ?
    `).all(...recentParams);

    recent.forEach(r => {
      if (!seen.has(r.id)) {
        results.push(r);
        seen.add(r.id);
      }
    });
  }

  const bm25Scored = bm25Rank(results, tokens);

  const K_RRF = 60;
  const withVector = bm25Scored.map((doc, bm25Index) => {
    let vectorScore = 0;
    if (queryVec) {
      if (vectorScoreMap.has(doc.id)) {
        vectorScore = vectorScoreMap.get(doc.id);
      } else if (doc.embedding) {
        const docVec = decodeEmbedding(doc.embedding);
        if (docVec) {
          vectorScore = cosineSimilarity(queryVec, docVec);
          vectorCache.set(doc.id, { vec: docVec, project: doc.project || '' });
        }
      }
    }
    return { ...doc, _cosine: vectorScore, _bm25Rank: (doc._bm25 && doc._bm25 > 0) ? (bm25Index + 1) : null };
  });

  const filtered = withVector.filter(doc => {
    if (doc._bm25 && doc._bm25 > 0) return true;
    return doc._cosine >= 0.25;
  });

  const sortedByVector = [...filtered].sort((a, b) => b._cosine - a._cosine);
  const vectorRankMap = new Map();
  sortedByVector.forEach((doc, idx) => {
    if (doc._cosine > 0) vectorRankMap.set(doc.id, idx + 1);
  });

  const fusedScored = filtered.map(doc => {
    const vRank = vectorRankMap.get(doc.id) || null;
    const bRank = doc._bm25Rank || null;

    const rrfScore = (bRank ? 1 / (K_RRF + bRank) : 0) + (vRank ? 1 / (K_RRF + vRank) : 0);
    const relevanceScore = (doc._cosine || 0) + (doc._bm25 ? Math.min(1.0, doc._bm25 * 0.1) : 0) + (rrfScore * 10);

    const ageMs = Date.now() - new Date(doc.timestamp).getTime();
    const ageDays = ageMs / (1000 * 60 * 60 * 24);
    const recencyWeight = isNaN(ageDays) ? 1 : (0.5 + 0.5 * Math.pow(0.5, ageDays / 180));

    const finalScore = relevanceScore * recencyWeight;
    return { ...doc, _recency: recencyWeight, score: finalScore };
  });

  const ranked = fusedScored
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);

  if (reinforce) {
    const refTs = new Date().toISOString();
    const reinforceStmt = prepare('UPDATE memories SET confidence = MIN(1.0, confidence + 0.1), last_referenced_at = ? WHERE id = ?');
    for (const r of ranked) {
      if ((r._bm25 && r._bm25 > 0) || (r._cosine && r._cosine >= 0.35)) {
        try {
          reinforceStmt.run(refTs, r.id);
          r.confidence = Math.min(1.0, (r.confidence ?? 1.0) + 0.1);
          r.last_referenced_at = refTs;
        } catch (_) {}
      }
    }
  }

  const sanitized = ranked.map(doc => {
    const { embedding: _emb, ...rest } = doc;
    return { ...rest, has_embedding: Boolean(doc.embedding && doc.embedding.length > 0) };
  });

  if (tokenBudget > 0) {
    let charCount = 0;
    const trimmed = [];
    for (const r of sanitized) {
      charCount += (r.content || '').length;
      if (charCount > tokenBudget * 4) break;
      trimmed.push(r);
    }
    console.error(`[DB READ] searchMemories Fused ranked ${sanitized.length}, budget-trimmed to ${trimmed.length}`);
    return trimmed;
  }

  console.error(`[DB READ] searchMemories Fused ranked ${sanitized.length} results`);
  return sanitized;
}

/** Hybrid BM25 search for lessons. */
function searchLessons(query, project = '', minConfidence = 0.0, limit = 5) {
  const normProject = project || '';
  const rawTokens = tokenise(query);
  const tokens = expandQueryConcepts(rawTokens, normProject);
  console.error(`[DB READ] searchLessons query="${query}" expanded=[${tokens.join(',')}]`);

  let results = [];
  try {
    const ftsQ = buildFtsQuery(rawTokens);
    if (ftsQ) {
      results = normProject
        ? prepare('SELECT l.* FROM lessons_fts f JOIN lessons l ON l.id = CAST(f.content_id AS INTEGER) WHERE lessons_fts MATCH ? AND l.project = ? AND l.confidence >= ? ORDER BY l.confidence DESC LIMIT ?').all(ftsQ, normProject, minConfidence, limit * 3)
        : prepare('SELECT l.* FROM lessons_fts f JOIN lessons l ON l.id = CAST(f.content_id AS INTEGER) WHERE lessons_fts MATCH ? AND l.confidence >= ? ORDER BY l.confidence DESC LIMIT ?').all(ftsQ, minConfidence, limit * 3);
    }
  } catch (_) {}

  if (results.length === 0 && tokens.length > 0) {
    const cc = tokens.map(() => 'content LIKE ?').join(' OR ');
    const xc = tokens.map(() => 'context LIKE ?').join(' OR ');
    const tc = tokens.map(() => 'tags LIKE ?').join(' OR ');
    const params = [];
    tokens.forEach(t => params.push(`%${t}%`));
    tokens.forEach(t => params.push(`%${t}%`));
    tokens.forEach(t => params.push(`%${t}%`));
    if (normProject) params.push(normProject);
    params.push(minConfidence, limit * 3);
    results = prepare(`
      SELECT * FROM lessons WHERE ((${cc}) OR (${xc}) OR (${tc})) ${normProject ? 'AND project = ?' : ''} AND confidence >= ? ORDER BY confidence DESC LIMIT ?
    `).all(...params);
  }

  return bm25Rank(results, tokens).slice(0, limit);
}

module.exports = {
  tokenise,
  buildFtsQuery,
  bm25Rank,
  expandQueryConcepts,
  indexConceptEdges,
  searchMemories,
  searchLessons,
};
