'use strict';

const fs = require('fs');
const path = require('path');
const { ROOT_DIR, MEMCORE_DIR } = require('./config.js');
const { prepare } = require('./db.js');

let pipelineInstance = null;
let pipelinePromise = null;
const embeddingLRUCache = new Map();
const MAX_EMBEDDING_CACHE = 256;
const vectorCache = new Map(); // Map<string, { vec: Float32Array, project: string }>
let vectorCacheLoaded = false;

/** Encode a numerical embedding vector into a compact Float32Array Buffer BLOB. */
function encodeEmbedding(vec) {
  if (!vec) return null;
  const f32 = vec instanceof Float32Array ? vec : new Float32Array(vec);
  if (f32.length === 0) return null;
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);
}

/** Decode an embedding from a Uint8Array/Buffer BLOB or legacy JSON string into Float32Array. */
function decodeEmbedding(raw) {
  if (raw == null) return null;
  if (raw instanceof Float32Array) {
    return raw.length > 0 ? raw : null;
  }
  if (Array.isArray(raw)) {
    return raw.length > 0 ? new Float32Array(raw) : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
      const parsed = JSON.parse(trimmed);
      if (!Array.isArray(parsed) || parsed.length === 0) return null;
      return new Float32Array(parsed);
    } catch (_) {
      return null;
    }
  }
  if (raw instanceof Uint8Array || ArrayBuffer.isView(raw)) {
    if (raw.byteLength === 0 || raw.byteLength % 4 !== 0) return null;
    const copied = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
    return new Float32Array(copied);
  }
  if (raw instanceof ArrayBuffer) {
    if (raw.byteLength === 0 || raw.byteLength % 4 !== 0) return null;
    return new Float32Array(raw.slice(0));
  }
  return null;
}

/** Calculate Cosine Similarity between two numerical vectors (Float32Array or Array). */
function cosineSimilarity(vecA, vecB) {
  if (!vecA || !vecB) return 0;
  const len = vecA.length;
  if (!len || len !== vecB.length) return 0;
  let dotProduct = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i++) {
    const a = vecA[i];
    const b = vecB[i];
    dotProduct += a * b;
    normA += a * a;
    normB += b * b;
  }
  if (normA === 0 || normB === 0) return 0;
  return dotProduct / (Math.sqrt(normA) * Math.sqrt(normB));
}

/** Lazily populate the in-memory vector cache from memories.embedding. */
function ensureVectorCache() {
  if (vectorCacheLoaded) return vectorCache;
  try {
    const rows = prepare('SELECT id, project, embedding FROM memories WHERE embedding IS NOT NULL').all();
    for (const row of rows) {
      const vec = decodeEmbedding(row.embedding);
      if (vec) {
        vectorCache.set(row.id, { vec, project: row.project || '' });
      }
    }
    vectorCacheLoaded = true;
  } catch (err) {
    console.error('[MemCore] Vector cache load error:', err.message);
  }
  return vectorCache;
}

/** Replace the in-memory vector cache contents (used after full DB import). */
function replaceVectorCache(entries) {
  vectorCache.clear();
  for (const [id, entry] of entries) {
    vectorCache.set(id, entry);
  }
  vectorCacheLoaded = true;
}

/** Reset the in-memory vector cache state so it reloads lazily from SQLite. */
function resetVectorCache() {
  vectorCache.clear();
  vectorCacheLoaded = false;
}

/** Generate 384-dimensional normalized vector embedding via local Wasm Transformers.js */
async function getEmbedding(text) {
  if (!text) return null;
  const trimmed = text.trim();
  if (embeddingLRUCache.has(trimmed)) {
    const cached = embeddingLRUCache.get(trimmed);
    embeddingLRUCache.delete(trimmed);
    embeddingLRUCache.set(trimmed, cached);
    return cached;
  }
  try {
    if (!pipelinePromise) {
      pipelinePromise = (async () => {
        let transformers;
        try {
          transformers = require('@xenova/transformers');
        } catch (e) {
          const fallbackPath = path.join(MEMCORE_DIR, 'node_modules', '@xenova', 'transformers');
          transformers = require(fallbackPath);
        }
        const { pipeline, env } = transformers;
        const memcoreCacheDir = path.join(MEMCORE_DIR, '.cache');
        const rootCacheDir = path.join(ROOT_DIR, '.cache');
        env.cacheDir = fs.existsSync(memcoreCacheDir) || !fs.existsSync(rootCacheDir)
          ? memcoreCacheDir
          : rootCacheDir;

        // Enable Multi-Threading and SIMD for high-speed crash-free execution on Node v24+
        env.backends.onnx.wasm.numThreads = 4;
        env.backends.onnx.wasm.simd = true;

        return await pipeline('feature-extraction', 'Xenova/all-MiniLM-L6-v2', { device: 'wasm' });
      })().catch((err) => {
        pipelinePromise = null;
        throw err;
      });
    }
    pipelineInstance = await pipelinePromise;
    const output = await pipelineInstance(text, { pooling: 'mean', normalize: true });
    const vec = new Float32Array(output.data);
    if (embeddingLRUCache.size >= MAX_EMBEDDING_CACHE) {
      const firstKey = embeddingLRUCache.keys().next().value;
      embeddingLRUCache.delete(firstKey);
    }
    embeddingLRUCache.set(trimmed, vec);
    return vec;
  } catch (err) {
    console.error('[MemCore] Embedding error:', err.message);
    return null;
  }
}

/** Low-priority async backfill for up to 25 memories missing embeddings. */
async function backfillNullEmbeddings() {
  let rows;
  try {
    rows = prepare('SELECT id, content, project FROM memories WHERE embedding IS NULL LIMIT 25').all();
  } catch (_) {
    return;
  }
  if (!rows || rows.length === 0) return;

  const updateStmt = prepare('UPDATE memories SET embedding = ? WHERE id = ?');
  let backfilled = 0;
  for (const row of rows) {
    if (!row.content) continue;
    await new Promise(resolve => setImmediate(resolve));
    const vec = await getEmbedding(row.content);
    if (!vec) continue;
    const blob = encodeEmbedding(vec);
    try {
      updateStmt.run(blob, row.id);
      vectorCache.set(row.id, { vec: vec instanceof Float32Array ? vec : new Float32Array(vec), project: row.project || '' });
      backfilled++;
    } catch (_) {}
  }
  if (backfilled > 0) {
    console.error(`[MemCore] Backfilled embeddings for ${backfilled} memories.`);
  }
}

module.exports = {
  MAX_EMBEDDING_CACHE,
  embeddingLRUCache,
  vectorCache,
  encodeEmbedding,
  decodeEmbedding,
  cosineSimilarity,
  ensureVectorCache,
  replaceVectorCache,
  resetVectorCache,
  getEmbedding,
  backfillNullEmbeddings,
};
