/**
 * MemCore Improvements Verification Test (AM-01)
 * Tests:
 * 1. POST /agentmemory/remember omits raw embedding and sets has_embedding === true
 * 2. POST /agentmemory/smart-search items omit embedding
 * 3. GET /agentmemory/memories items omit embedding and include has_embedding (1 or true)
 * 4. GET /agentmemory/export preserves embedding on exported memories
 */

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { encodeEmbedding, decodeEmbedding, cosineSimilarity } = require('./index.js');

const PORT = parseInt(process.env.MEMCORE_PORT || '3111', 10);
const HOST = '127.0.0.1';

let passed = 0;
let failed = 0;

function pass(name, detail = '') {
  passed++;
  console.log(`[PASS] ${name}${detail ? ' - ' + detail : ''}`);
}

function fail(name, detail = '') {
  failed++;
  console.error(`[FAIL] ${name}${detail ? ' - ' + detail : ''}`);
}

function req(method, path, body = null, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const data = body === null ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const options = {
      hostname: HOST,
      port: PORT,
      path: '/agentmemory' + path,
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(data !== null ? { 'Content-Length': Buffer.byteLength(data) } : {}),
        ...extraHeaders
      }
    };

    const request = http.request(options, (res) => {
      let resBody = '';
      res.on('data', chunk => { resBody += chunk; });
      res.on('end', () => {
        try {
          const parsed = resBody ? JSON.parse(resBody) : null;
          resolve({ status: res.statusCode, headers: res.headers, data: parsed });
        } catch (_) {
          resolve({ status: res.statusCode, headers: res.headers, data: resBody });
        }
      });
    });

    request.on('error', reject);
    if (data !== null) request.write(data);
    request.end();
  });
}

async function runTests() {
  console.log(`--- Starting MemCore AM-01 Improvements Verification (port ${PORT}) ---`);

  const testProject = `am01-test-${Date.now()}`;
  const uniqueContent = `AM-01 embedding strip verification token ${Date.now()} ${Math.random().toString(36).slice(2)}`;
  const createdIds = [];
  const createdLessonIds = [];

  try {
    // 1. POST /agentmemory/remember
    console.log('\n1. POST /agentmemory/remember');
    const rememberRes = await req('POST', '/remember', {
      content: uniqueContent,
      type: 'arch',
      concepts: 'embedding,strip,am01',
      project: testProject
    });
    assert.strictEqual(rememberRes.status, 201, `Expected 201, got ${rememberRes.status}`);
    assert(rememberRes.data && rememberRes.data.id, 'Expected created memory id');
    createdIds.push(rememberRes.data.id);

    assert.strictEqual(rememberRes.data.embedding, undefined, 'Expected embedding to be omitted from remember response');
    assert.strictEqual(rememberRes.data.has_embedding, true, 'Expected has_embedding === true on remember response');
    pass('POST /agentmemory/remember omits raw embedding and includes has_embedding === true');

    // 2. POST /agentmemory/smart-search
    console.log('\n2. POST /agentmemory/smart-search');
    const searchRes = await req('POST', '/smart-search', {
      query: uniqueContent,
      project: testProject,
      limit: 5
    });
    assert.strictEqual(searchRes.status, 200, `Expected 200, got ${searchRes.status}`);
    assert(Array.isArray(searchRes.data) && searchRes.data.length > 0, 'Expected non-empty smart-search results');
    for (const item of searchRes.data) {
      assert.strictEqual(item.embedding, undefined, `Expected embedding to be omitted on smart-search item ${item.id}`);
    }
    const matchedSearch = searchRes.data.find(m => m.id === rememberRes.data.id);
    assert(matchedSearch, 'Expected created memory in smart-search results');
    assert.strictEqual(matchedSearch.has_embedding, true, 'Expected has_embedding === true on smart-search item');
    pass('POST /agentmemory/smart-search items omit embedding and include has_embedding');

    // 3. GET /agentmemory/memories
    console.log('\n3. GET /agentmemory/memories');
    const listRes = await req('GET', `/memories?project=${encodeURIComponent(testProject)}&limit=20`);
    assert.strictEqual(listRes.status, 200, `Expected 200, got ${listRes.status}`);
    assert(Array.isArray(listRes.data) && listRes.data.length > 0, 'Expected non-empty memories list');
    for (const item of listRes.data) {
      assert.strictEqual(item.embedding, undefined, `Expected embedding to be omitted on list item ${item.id}`);
      assert(item.has_embedding === 1 || item.has_embedding === true, `Expected has_embedding (1 or true) on list item ${item.id}, got ${item.has_embedding}`);
    }
    pass('GET /agentmemory/memories items omit embedding and include has_embedding');

    // 4. GET /agentmemory/export
    console.log('\n4. GET /agentmemory/export');
    const exportRes = await req('GET', '/export');
    assert.strictEqual(exportRes.status, 200, `Expected 200, got ${exportRes.status}`);
    assert(exportRes.data && Array.isArray(exportRes.data.memories), 'Expected memories array in export');
    const exportedMem = exportRes.data.memories.find(m => m.id === rememberRes.data.id);
    assert(exportedMem, 'Expected created memory in export');
    assert(typeof exportedMem.embedding === 'string' && exportedMem.embedding.length > 2, 'Expected full embedding string preserved in export');
    pass('GET /agentmemory/export preserves full embedding on exported memories');

    // 5. CORS origin restriction (AM-02)
    console.log('\n5. CORS origin restriction');
    const loopbackOrigin = 'http://localhost:3111';
    const loopbackCorsRes = await req('GET', '/livez', null, { Origin: loopbackOrigin });
    assert.strictEqual(loopbackCorsRes.status, 200, `Expected 200, got ${loopbackCorsRes.status}`);
    assert.strictEqual(
      loopbackCorsRes.headers['access-control-allow-origin'],
      loopbackOrigin,
      `Expected Access-Control-Allow-Origin to echo ${loopbackOrigin}, got ${loopbackCorsRes.headers['access-control-allow-origin']}`
    );

    const evilCorsRes = await req('GET', '/livez', null, { Origin: 'https://evil.example' });
    assert.strictEqual(evilCorsRes.status, 200, `Expected 200, got ${evilCorsRes.status}`);
    assert.strictEqual(
      evilCorsRes.headers['access-control-allow-origin'],
      undefined,
      `Expected no Access-Control-Allow-Origin for external origin, got ${evilCorsRes.headers['access-control-allow-origin']}`
    );
    pass('CORS allows loopback origin and omits Access-Control-Allow-Origin for external origin');

    // 6. OPTIONS preflight includes PATCH (AM-02)
    console.log('\n6. OPTIONS preflight methods');
    const optionsRes = await req('OPTIONS', '/memories', null, { Origin: loopbackOrigin });
    assert.strictEqual(optionsRes.status, 204, `Expected 204, got ${optionsRes.status}`);
    const allowMethods = optionsRes.headers['access-control-allow-methods'] || '';
    assert(
      allowMethods.split(',').map(m => m.trim()).includes('PATCH'),
      `Expected Access-Control-Allow-Methods to include PATCH, got ${allowMethods}`
    );
    pass('OPTIONS preflight includes PATCH in Access-Control-Allow-Methods');

    // 7. Oversized (> 2 MB) POST body returns HTTP 413 (AM-02)
    console.log('\n7. Oversized POST body (> 2 MB)');
    const oversizedPayload = JSON.stringify({ content: 'a'.repeat(2 * 1024 * 1024 + 1024) });
    const oversizedRes = await req('POST', '/remember', oversizedPayload);
    assert.strictEqual(oversizedRes.status, 413, `Expected 413, got ${oversizedRes.status}`);
    pass('Oversized (> 2 MB) POST body returns HTTP 413');

    // 8. Static XSS & attribute-injection checks in viewer.html (AM-03)
    console.log('\n8. Static XSS & attribute-injection checks in viewer.html');
    const viewerHtml = fs.readFileSync(path.join(__dirname, 'viewer.html'), 'utf8');
    assert(!viewerHtml.includes('${s.scope'), 'Expected no unescaped ${s.scope in viewer.html');
    assert(!viewerHtml.includes("endSession('${s.id}')"), "Expected no endSession('${s.id}') in viewer.html");
    const forbiddenOnclicks = [
      "onclick=\"filterByConcept('",
      "onclick=\"cancelEditMemory('",
      "onclick=\"saveEditMemory('",
      "onclick=\"endSession('"
    ];
    for (const pattern of forbiddenOnclicks) {
      assert(!viewerHtml.includes(pattern), `Expected no ${pattern} in viewer.html`);
    }
    pass('viewer.html passes static XSS and attribute-injection checks');

    // 9. Single-sided orphan concept edge pruning on consolidate (AM-04)
    console.log('\n9. Single-sided orphan concept edge pruning on consolidate');
    const sharedAliveRes = await req('POST', '/remember', {
      content: `AM-04 alive shared concept memory ${Date.now()} ${Math.random().toString(36).slice(2)}`,
      type: 'arch',
      concepts: 'am04sharedconcept,am04aliveconcept',
      project: testProject
    });
    assert.strictEqual(sharedAliveRes.status, 201, `Expected 201, got ${sharedAliveRes.status}`);
    createdIds.push(sharedAliveRes.data.id);

    const sharedDeadRes = await req('POST', '/remember', {
      content: `AM-04 dead unique concept memory ${Date.now()} ${Math.random().toString(36).slice(2)}`,
      type: 'arch',
      concepts: 'am04sharedconcept,am04deadconcept',
      project: testProject
    });
    assert.strictEqual(sharedDeadRes.status, 201, `Expected 201, got ${sharedDeadRes.status}`);

    const delDeadRes = await req('DELETE', `/memories/${sharedDeadRes.data.id}`);
    assert.strictEqual(delDeadRes.status, 200, `Expected 200 on delete, got ${delDeadRes.status}`);

    const consolidateRes = await req('POST', '/consolidate');
    assert.strictEqual(consolidateRes.status, 200, `Expected 200 on consolidate, got ${consolidateRes.status}`);

    const conceptsAfterConsolidate = await req('GET', `/concepts?project=${encodeURIComponent(testProject)}&limit=100`);
    assert.strictEqual(conceptsAfterConsolidate.status, 200, `Expected 200, got ${conceptsAfterConsolidate.status}`);
    const hasDeadEdge = conceptsAfterConsolidate.data.some(
      e => e.concept_a === 'am04deadconcept' || e.concept_b === 'am04deadconcept'
    );
    const hasAliveEdge = conceptsAfterConsolidate.data.some(
      e => (e.concept_a === 'am04aliveconcept' && e.concept_b === 'am04sharedconcept') ||
           (e.concept_a === 'am04sharedconcept' && e.concept_b === 'am04aliveconcept')
    );
    assert(!hasDeadEdge, 'Expected single-sided orphan edge involving am04deadconcept to be pruned');
    assert(hasAliveEdge, 'Expected active edge between am04aliveconcept and am04sharedconcept to remain');
    pass('Single-sided orphan concept edge pruned by POST /agentmemory/consolidate');

    // 10. Dedup merge does not double-increment existing concept pair weights (AM-04)
    console.log('\n10. Dedup merge concept edge weight preservation');
    const dedupContent = `AM-04 dedup merge edge weight verification ${Date.now()} ${Math.random().toString(36).slice(2)}`;
    const dedupFirstRes = await req('POST', '/remember', {
      content: dedupContent,
      type: 'arch',
      concepts: 'am04dedupa,am04dedupb',
      project: testProject
    });
    assert.strictEqual(dedupFirstRes.status, 201, `Expected 201, got ${dedupFirstRes.status}`);
    createdIds.push(dedupFirstRes.data.id);

    const dedupSecondRes = await req('POST', '/remember', {
      content: dedupContent,
      type: 'arch',
      concepts: 'am04dedupa,am04dedupb,am04dedupc',
      project: testProject
    });
    assert.strictEqual(dedupSecondRes.status, 201, `Expected 201, got ${dedupSecondRes.status}`);
    assert.strictEqual(dedupSecondRes.data.merged, true, 'Expected second save to merge with existing memory');
    assert.strictEqual(dedupSecondRes.data.id, dedupFirstRes.data.id, 'Expected merged memory id to match original');

    const conceptsAfterDedup = await req('GET', `/concepts?project=${encodeURIComponent(testProject)}&limit=100`);
    assert.strictEqual(conceptsAfterDedup.status, 200, `Expected 200, got ${conceptsAfterDedup.status}`);
    const findEdge = (x, y) => {
      const [a, b] = [x, y].sort();
      return conceptsAfterDedup.data.find(e => e.concept_a === a && e.concept_b === b);
    };
    const existingEdge = findEdge('am04dedupa', 'am04dedupb');
    const newEdgeAC = findEdge('am04dedupa', 'am04dedupc');
    const newEdgeBC = findEdge('am04dedupb', 'am04dedupc');
    assert(existingEdge && existingEdge.weight === 1, `Expected existing edge weight === 1, got ${existingEdge ? existingEdge.weight : 'missing'}`);
    assert(newEdgeAC && newEdgeAC.weight === 1, `Expected new edge (a, c) weight === 1, got ${newEdgeAC ? newEdgeAC.weight : 'missing'}`);
    assert(newEdgeBC && newEdgeBC.weight === 1, `Expected new edge (b, c) weight === 1, got ${newEdgeBC ? newEdgeBC.weight : 'missing'}`);
    pass('Dedup merge with extra tag preserves existing concept pair weight and indexes new edges');

    // 11. DELETE /agentmemory/slot/:label returns 404 with success === false for missing slot (AM-06)
    console.log('\n11. DELETE /agentmemory/slot/:label missing slot');
    const missingLabel = `nonexistent-slot-${Date.now()}`;
    const delMissingSlotRes = await req('DELETE', `/slot/${encodeURIComponent(missingLabel)}`);
    assert.strictEqual(delMissingSlotRes.status, 404, `Expected 404, got ${delMissingSlotRes.status}`);
    assert.strictEqual(delMissingSlotRes.data && delMissingSlotRes.data.success, false, 'Expected success === false on 404');
    assert.strictEqual(delMissingSlotRes.data && delMissingSlotRes.data.label, missingLabel, 'Expected label echoed in response');
    pass('DELETE /agentmemory/slot/:label returns 404 with success === false for missing slot');

    // 12. Export/import round-trip preserves last_referenced_at (AM-06)
    console.log('\n12. Export/import round-trip preserves last_referenced_at');
    const preExportRes = await req('GET', '/export');
    assert.strictEqual(preExportRes.status, 200, `Expected 200 on export, got ${preExportRes.status}`);
    const snapshot = preExportRes.data;
    const targetMem = snapshot.memories.find(m => m.id === rememberRes.data.id);
    assert(targetMem, 'Expected test memory in export snapshot');
    const expectedRefAt = '2026-11-26T12:34:56.000Z';
    targetMem.last_referenced_at = expectedRefAt;

    const importRes = await req('POST', '/import', snapshot);
    assert.strictEqual(importRes.status, 200, `Expected 200 on import, got ${importRes.status}`);
    assert.strictEqual(importRes.data && importRes.data.success, true, 'Expected success === true on import');

    const postExportRes = await req('GET', '/export');
    assert.strictEqual(postExportRes.status, 200, `Expected 200 on post-import export, got ${postExportRes.status}`);
    const reimportedMem = postExportRes.data.memories.find(m => m.id === rememberRes.data.id);
    assert(reimportedMem, 'Expected test memory in post-import export');
    assert.strictEqual(
      reimportedMem.last_referenced_at,
      expectedRefAt,
      `Expected last_referenced_at === ${expectedRefAt}, got ${reimportedMem.last_referenced_at}`
    );
    pass('Export/import round-trip preserves last_referenced_at');

    // 13. encodeEmbedding / decodeEmbedding round-trip and legacy JSON compatibility (AM-07)
    console.log('\n13. encodeEmbedding / decodeEmbedding round-trip and legacy JSON decoding');
    const sampleVec = Array.from({ length: 384 }, (_, i) => Math.sin(i + 1) * 0.1);
    const encodedBlob = encodeEmbedding(sampleVec);
    assert(Buffer.isBuffer(encodedBlob), 'Expected encodeEmbedding to return a Buffer');
    assert.strictEqual(encodedBlob.byteLength, 1536, `Expected 1536 bytes for 384 floats, got ${encodedBlob.byteLength}`);

    const decodedBlob = decodeEmbedding(encodedBlob);
    assert(decodedBlob instanceof Float32Array, 'Expected decodeEmbedding(Buffer) to return Float32Array');
    assert.strictEqual(decodedBlob.length, 384, `Expected 384 floats, got ${decodedBlob.length}`);
    for (let i = 0; i < 384; i++) {
      assert(Math.abs(decodedBlob[i] - Math.fround(sampleVec[i])) < 1e-6, `Mismatch at index ${i}`);
    }

    // Verify safe copy/slice when byteOffset is not 4-byte aligned
    const unalignedWrapper = Buffer.alloc(1540);
    encodedBlob.copy(unalignedWrapper, 2);
    const unalignedSlice = unalignedWrapper.subarray(2, 1538);
    const decodedUnaligned = decodeEmbedding(unalignedSlice);
    assert(decodedUnaligned instanceof Float32Array && decodedUnaligned.length === 384, 'Expected unaligned Uint8Array slice to decode safely');
    assert.strictEqual(decodeEmbedding(Buffer.from([1, 2, 3])), null, 'Expected non-multiple-of-4 buffer to return null');

    const legacyJsonStr = JSON.stringify(sampleVec);
    const decodedLegacy = decodeEmbedding(legacyJsonStr);
    assert(decodedLegacy instanceof Float32Array, 'Expected decodeEmbedding(JSON string) to return Float32Array');
    assert.strictEqual(decodedLegacy.length, 384, `Expected 384 floats from legacy JSON, got ${decodedLegacy.length}`);
    const simRoundTrip = cosineSimilarity(decodedBlob, decodedLegacy);
    assert(simRoundTrip > 0.9999, `Expected cosineSimilarity ~ 1.0, got ${simRoundTrip}`);
    pass('encodeEmbedding / decodeEmbedding round-trips 384 floats in 1,536 bytes and decodes legacy JSON');

    // 14. Export JSON-parseable embeddings + import + smart-search vector similarity (AM-07)
    console.log('\n14. Export JSON embedding + import + smart-search vector similarity');
    const semanticContent = 'Photosynthesis converts sunlight into chemical energy inside plant chloroplasts';
    const semanticSaveRes = await req('POST', '/remember', {
      content: semanticContent,
      type: 'arch',
      concepts: 'am07botany,am07chloroplast',
      project: testProject
    });
    assert.strictEqual(semanticSaveRes.status, 201, `Expected 201, got ${semanticSaveRes.status}`);
    createdIds.push(semanticSaveRes.data.id);

    const am07ExportRes = await req('GET', '/export');
    assert.strictEqual(am07ExportRes.status, 200, `Expected 200 on export, got ${am07ExportRes.status}`);
    const exportedSemantic = am07ExportRes.data.memories.find(m => m.id === semanticSaveRes.data.id);
    assert(exportedSemantic, 'Expected newly saved memory in export');
    assert.strictEqual(typeof exportedSemantic.embedding, 'string', 'Expected exported embedding to be a JSON string');
    const parsedExportEmb = JSON.parse(exportedSemantic.embedding);
    assert(Array.isArray(parsedExportEmb) && parsedExportEmb.length === 384, `Expected 384-dim JSON-parseable embedding, got length ${parsedExportEmb && parsedExportEmb.length}`);

    const am07ImportRes = await req('POST', '/import', am07ExportRes.data);
    assert.strictEqual(am07ImportRes.status, 200, `Expected 200 on import, got ${am07ImportRes.status}`);
    assert.strictEqual(am07ImportRes.data && am07ImportRes.data.success, true, 'Expected success === true on import');

    const vectorSearchRes = await req('POST', '/smart-search', {
      query: 'how green leaves transform solar rays into sugar fuel',
      project: testProject,
      limit: 5
    });
    assert.strictEqual(vectorSearchRes.status, 200, `Expected 200 on smart-search, got ${vectorSearchRes.status}`);
    const matchedSemantic = vectorSearchRes.data.find(m => m.id === semanticSaveRes.data.id);
    assert(matchedSemantic, 'Expected imported memory to be found via vector similarity after import');
    assert(matchedSemantic._cosine >= 0.25, `Expected _cosine >= 0.25, got ${matchedSemantic._cosine}`);
    assert.strictEqual(matchedSemantic.has_embedding, true, 'Expected has_embedding === true on vector match');
    assert.strictEqual(matchedSemantic.embedding, undefined, 'Expected raw embedding omitted on smart-search result');
    pass('GET /export returns JSON-parseable embeddings and POST /import + smart-search finds them by vector similarity');

    // 15. FTS5 reserved operators and lessons join (AM-08)
    console.log('\n15. FTS5 reserved operators in smart-search and lessons/search');
    const ftsOpProject = `am08-fts-${Date.now()}`;
    const fullMatchMemRes = await req('POST', '/remember', {
      content: 'Gateway request failed with 404 not found or upstream error near socket timeout',
      type: 'bug',
      concepts: 'am08fts,gateway,timeout',
      project: ftsOpProject
    });
    assert.strictEqual(fullMatchMemRes.status, 201, `Expected 201, got ${fullMatchMemRes.status}`);
    createdIds.push(fullMatchMemRes.data.id);

    const partialMatchMemRes = await req('POST', '/remember', {
      content: 'Background batch synchronization hit a connection timeout after 5000ms',
      type: 'bug',
      concepts: 'am08fts,sync',
      project: ftsOpProject
    });
    assert.strictEqual(partialMatchMemRes.status, 201, `Expected 201, got ${partialMatchMemRes.status}`);
    createdIds.push(partialMatchMemRes.data.id);

    const ftsQuery = 'not found or error near timeout';
    const ftsSearchRes = await req('POST', '/smart-search', {
      query: ftsQuery,
      project: ftsOpProject,
      limit: 10
    });
    assert.strictEqual(ftsSearchRes.status, 200, `Expected 200 on smart-search, got ${ftsSearchRes.status}`);
    assert(Array.isArray(ftsSearchRes.data) && ftsSearchRes.data.length >= 2, 'Expected both full and partial FTS5 OR matches');
    assert.strictEqual(ftsSearchRes.data[0].id, fullMatchMemRes.data.id, 'Expected multi-term match to rank first');

    const lessonSaveRes = await req('POST', '/lessons', {
      content: `AM-08 lesson ${Date.now()}: always log upstream error near timeout or resource not found`,
      context: 'http-client',
      confidence: 1.0,
      project: ftsOpProject,
      tags: 'am08fts,timeout'
    });
    assert.strictEqual(lessonSaveRes.status, 201, `Expected 201 on lesson save, got ${lessonSaveRes.status}`);
    createdLessonIds.push(lessonSaveRes.data.id);

    const lessonSearchRes = await req('POST', '/lessons/search', {
      query: ftsQuery,
      project: ftsOpProject,
      limit: 5
    });
    assert.strictEqual(lessonSearchRes.status, 200, `Expected 200 on lessons/search, got ${lessonSearchRes.status}`);
    assert(
      Array.isArray(lessonSearchRes.data) && lessonSearchRes.data.some(l => l.id === lessonSaveRes.data.id),
      'Expected saved lesson in lessons/search results with reserved FTS5 operators'
    );
    pass('FTS5 reserved operators ("not found or error near timeout") work cleanly in smart-search and lessons/search');

    // 16. Semantic recall not starved when 12+ other memories share a lexical keyword (AM-08)
    console.log('\n16. Semantic recall not starved by 12+ lexical keyword matches');
    const semProject = `am08-sem-${Date.now()}`;
    const distractorTopics = [
      'telemetry snapshot for kubernetes ingress controller pod restart counts',
      'telemetry counter for redis eviction rate on session cache cluster',
      'telemetry gauge for postgres vacuum worker memory consumption',
      'telemetry histogram for grpc load balancer round trip latency',
      'telemetry alert for kafka consumer group lag on billing topic',
      'telemetry trace for oauth token refresh failure in mobile gateway',
      'telemetry metric for s3 multipart upload retry bandwidth usage',
      'telemetry report for elasticsearch shard reallocation disk io',
      'telemetry beacon for browser websocket reconnect backoff intervals',
      'telemetry sample for gpu inference batch queue depth saturation',
      'telemetry pulse for cron scheduler mutex lock contention delay',
      'telemetry audit for terraform state bucket versioning compliance',
      'telemetry check for dns resolver udp packet drop percentage',
      'telemetry event for webhook signature verification clock skew'
    ];
    const distractorIds = new Set();
    for (let i = 0; i < distractorTopics.length; i++) {
      const res = await req('POST', '/remember', {
        content: distractorTopics[i],
        type: 'observation',
        concepts: `am08sem,distractor${i}`,
        project: semProject
      });
      assert.strictEqual(res.status, 201, `Expected 201 for distractor ${i}, got ${res.status}`);
      createdIds.push(res.data.id);
      distractorIds.add(res.data.id);
    }
    assert.strictEqual(distractorIds.size, 14, 'Expected 14 distinct distractor memories');

    const semTargetRes = await req('POST', '/remember', {
      content: 'Photosynthesis converts sunlight into chemical energy inside plant chloroplasts',
      type: 'arch',
      concepts: 'am08botany,am08chloroplast',
      project: semProject
    });
    assert.strictEqual(semTargetRes.status, 201, `Expected 201 for semantic target, got ${semTargetRes.status}`);
    createdIds.push(semTargetRes.data.id);

    const semSearchRes = await req('POST', '/smart-search', {
      query: 'telemetry how green leaves transform solar rays into sugar fuel',
      project: semProject,
      limit: 5
    });
    assert.strictEqual(semSearchRes.status, 200, `Expected 200 on semantic search, got ${semSearchRes.status}`);
    const foundSemTarget = semSearchRes.data.find(m => m.id === semTargetRes.data.id);
    assert(foundSemTarget, 'Expected semantic target memory to be recalled despite 14 lexical "telemetry" matches');
    assert(foundSemTarget._cosine >= 0.25, `Expected _cosine >= 0.25, got ${foundSemTarget._cosine}`);
    pass('Semantic recall surfaces conceptually matching memory despite 12+ lexical keyword distractors');

    // 17. Multi-instance --daemon survival + relay mode over stdio without DB lock (AM-09)
    console.log('\n17. Multi-instance --daemon survival and MCP relay mode (AM-09)');
    await runAm09RelayTests();
    pass('Multi-instance --daemon survival and MCP relay mode handle initialize, tools/list, and tools/call without DB lock');

    // 18. EADDRINUSE transition closes DB and retries ECONNRESET after 250ms (AM-09)
    console.log('\n18. EADDRINUSE transition and ECONNRESET relay retry (AM-09)');
    await runAm09EaddrinuseRetryTest();
    pass('EADDRINUSE transitions cleanly into relay mode, releases DB handle, and retries once after ECONNRESET');

    // 19. /agentmemory/livez version matches package.json "3.1.0" and backup.js honors MEMCORE_DIR (AM-10)
    console.log('\n19. Version sync and backup.js MEMCORE_DIR support (AM-10)');
    await runAm10Tests();
    pass('/agentmemory/livez version matches package.json "3.1.0" and backup.js parses cleanly and honors MEMCORE_DIR');

    // 20. Module-DAG / export smoke test for src/*.js (AM-11)
    console.log('\n20. Module-DAG / export smoke test (AM-11)');
    runAm11ModuleSmokeTest();
    pass('All src/*.js modules require() cleanly without circular deps and expose expected exports');

    // 21. Dashboard endpoints & viewer.html layout/offline checks (AM-12)
    console.log('\n21. Dashboard /projects, type/offset filtering, and viewer.html layout checks');
    await runViewerDashboardTests(testProject);
    pass('Dashboard /projects, type/offset filters, and viewer.html layout/offline/CSP checks passed');
  } catch (err) {
    fail('AM-01 verification failed', err ? (err.stack || err.message || String(err)) : 'Unknown error');
  } finally {
    // Cleanup any test memories created
    for (const id of createdIds) {
      try {
        await req('DELETE', `/memories/${id}`);
      } catch (_) {}
    }
    for (const id of createdLessonIds) {
      try {
        await req('DELETE', `/lessons/${id}`);
      } catch (_) {}
    }
  }

  console.log('\n=============================================');
  console.log(`Results: Passed: ${passed}, Failed: ${failed}`);
  console.log('=============================================');
  process.exit(failed > 0 ? 1 : 0);
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, HOST, () => {
      const addr = srv.address();
      const freePort = addr && typeof addr === 'object' ? addr.port : 0;
      srv.close(() => resolve(freePort));
    });
  });
}

function rawHttpReq(targetPort, method, reqPath, body = null, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const data = body === null ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const request = http.request({
      hostname: HOST,
      port: targetPort,
      path: reqPath,
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(data !== null ? { 'Content-Length': Buffer.byteLength(data) } : {})
      }
    }, (res) => {
      let resBody = '';
      res.on('data', chunk => { resBody += chunk; });
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, data: resBody ? JSON.parse(resBody) : null });
        } catch (_) {
          resolve({ status: res.statusCode, data: resBody });
        }
      });
    });
    request.on('error', reject);
    request.setTimeout(timeoutMs, () => { request.destroy(); reject(new Error('HTTP timeout')); });
    if (data !== null) request.write(data);
    request.end();
  });
}

async function waitForLivez(targetPort, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await rawHttpReq(targetPort, 'GET', '/agentmemory/livez', null, 2000);
      if (res.status === 200) return res;
    } catch (_) {}
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for livez on port ${targetPort}`);
}

function sendMcpRequests(child, requests, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const expectedIds = new Set(requests.filter(r => r.id !== undefined).map(r => r.id));
    const responses = new Map();
    let stdoutBuf = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`Timed out waiting for MCP responses. Received ${responses.size}/${expectedIds.size}`));
    }, timeoutMs);

    const onData = (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      let nlIdx;
      while ((nlIdx = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, nlIdx).trim();
        stdoutBuf = stdoutBuf.slice(nlIdx + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg && msg.id !== undefined && expectedIds.has(msg.id)) {
            responses.set(msg.id, msg);
            if (responses.size === expectedIds.size && !settled) {
              settled = true;
              cleanup();
              resolve(responses);
            }
          }
        } catch (_) {}
      }
    };

    const onExit = (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`Child exited prematurely with code ${code} before all MCP responses arrived`));
    };

    const cleanup = () => {
      clearTimeout(timer);
      child.stdout.off('data', onData);
      child.off('exit', onExit);
    };

    child.stdout.on('data', onData);
    child.on('exit', onExit);

    for (const reqObj of requests) {
      child.stdin.write(JSON.stringify(reqObj) + '\n');
    }
  });
}

function waitForExit(child, timeoutMs = 5000) {
  if (child.exitCode !== null) return Promise.resolve(child.exitCode);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch (_) {}
      resolve(child.exitCode);
    }, timeoutMs);
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

async function runAm09RelayTests() {
  const relayPort = await getFreePort();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memcore-am09-relay-'));
  const indexPath = path.join(__dirname, 'index.js');
  const childEnv = { ...process.env, MEMCORE_PORT: String(relayPort), MEMCORE_DIR: tmpDir };

  let primary = null;
  let secondary = null;
  let secondaryStderr = '';

  try {
    primary = spawn(process.execPath, [indexPath, '--daemon'], {
      cwd: tmpDir,
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    primary.stderr.on('data', () => {});
    primary.stdout.on('data', () => {});

    await waitForLivez(relayPort);

    // Closing stdin on --daemon must NOT shut down the REST server
    primary.stdin.end();
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.strictEqual(primary.exitCode, null, 'Expected --daemon primary to stay alive after stdin closes');
    const liveAfterStdinClose = await rawHttpReq(relayPort, 'GET', '/agentmemory/livez');
    assert.strictEqual(liveAfterStdinClose.status, 200, 'Expected livez 200 after stdin closed in --daemon mode');

    // Start second instance on same MEMCORE_PORT and MEMCORE_DIR
    secondary = spawn(process.execPath, [indexPath], {
      cwd: tmpDir,
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    secondary.stderr.on('data', (d) => { secondaryStderr += d.toString('utf8'); });

    const mcpResponses = await sendMcpRequests(secondary, [
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'am09-test', version: '1.0' } }
      },
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'memory_diagnose', arguments: {} } }
    ]);

    const initRes = mcpResponses.get(1);
    assert(initRes && initRes.result && initRes.result.serverInfo, 'Expected initialize result');
    assert.strictEqual(initRes.result.serverInfo.name, 'memcore', 'Expected serverInfo.name === memcore');

    const listRes = mcpResponses.get(2);
    assert(listRes && listRes.result && Array.isArray(listRes.result.tools), 'Expected tools array from tools/list');
    assert(listRes.result.tools.some(t => t.name === 'memory_diagnose'), 'Expected memory_diagnose in tools/list');

    const diagRes = mcpResponses.get(3);
    assert(diagRes && diagRes.result && !diagRes.result.isError, 'Expected memory_diagnose tools/call to succeed');
    const diagPayload = JSON.parse(diagRes.result.content[0].text);
    assert.strictEqual(diagPayload.status, 'healthy', `Expected healthy status, got ${diagPayload.status}`);

    // Verify secondary relay instance does not hold a DB write lock
    const writeRes = await rawHttpReq(relayPort, 'POST', '/agentmemory/remember', {
      content: `AM-09 lock check ${Date.now()}`,
      type: 'observation',
      concepts: 'am09,relay',
      project: 'am09-test'
    });
    assert.strictEqual(writeRes.status, 201, `Expected primary DB write to succeed while relay is active, got ${writeRes.status}`);

    secondary.stdin.end();
    const secExit = await waitForExit(secondary);
    assert.strictEqual(secExit, 0, `Expected secondary relay to exit 0 on stdin close, got ${secExit}`);
    assert(secondaryStderr.toLowerCase().includes('relay mode'), `Expected relay mode log in secondary stderr, got: ${secondaryStderr}`);
  } finally {
    if (secondary && secondary.exitCode === null) {
      try { secondary.kill('SIGTERM'); } catch (_) {}
      await waitForExit(secondary, 2000);
    }
    if (primary && primary.exitCode === null) {
      try { primary.kill('SIGTERM'); } catch (_) {}
      await waitForExit(primary, 3000);
    }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
}

async function runAm09EaddrinuseRetryTest() {
  const racePort = await getFreePort();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memcore-am09-race-'));
  const indexPath = path.join(__dirname, 'index.js');
  let toolsListAttempts = 0;

  const mockServer = http.createServer((req, res) => {
    // Return 503 on /livez so checkServerAlive() returns false and startFullServer() hits EADDRINUSE
    if (req.url === '/agentmemory/livez') {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'starting' }));
      return;
    }
    if (req.url === '/agentmemory/tools-list') {
      toolsListAttempts++;
      if (toolsListAttempts === 1) {
        req.socket.destroy();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([
        { name: 'memory_diagnose', description: 'diag', inputSchema: { type: 'object', properties: {} } }
      ]));
      return;
    }
    if (req.url === '/agentmemory/mcp-call') {
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'healthy', via: 'eaddrinuse-retry' }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve, reject) => {
    mockServer.on('error', reject);
    mockServer.listen(racePort, HOST, resolve);
  });

  let child = null;
  let childStderr = '';
  try {
    child = spawn(process.execPath, [indexPath], {
      cwd: tmpDir,
      env: { ...process.env, MEMCORE_PORT: String(racePort), MEMCORE_DIR: tmpDir },
      stdio: ['pipe', 'pipe', 'pipe']
    });
    child.stderr.on('data', (d) => { childStderr += d.toString('utf8'); });

    const mcpResponses = await sendMcpRequests(child, [
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'am09-race', version: '1.0' } }
      },
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'memory_diagnose', arguments: {} } }
    ]);

    const listRes = mcpResponses.get(2);
    assert(listRes && listRes.result && Array.isArray(listRes.result.tools), 'Expected tools array after ECONNRESET retry');
    assert.strictEqual(listRes.result.tools.length, 1, 'Expected 1 tool from mock server after retry');
    assert.strictEqual(toolsListAttempts, 2, `Expected 2 tools-list attempts (1 retry), got ${toolsListAttempts}`);

    const callRes = mcpResponses.get(3);
    assert(callRes && callRes.result && !callRes.result.isError, 'Expected tools/call to succeed after EADDRINUSE transition');
    const callPayload = JSON.parse(callRes.result.content[0].text);
    assert.strictEqual(callPayload.via, 'eaddrinuse-retry', 'Expected response from mock server after EADDRINUSE transition');

    child.stdin.end();
    const exitCode = await waitForExit(child);
    assert.strictEqual(exitCode, 0, `Expected exit 0, got ${exitCode}`);
    assert(childStderr.includes('transitioning to relay mode'), `Expected EADDRINUSE relay transition log, got: ${childStderr}`);
  } finally {
    if (child && child.exitCode === null) {
      try { child.kill('SIGTERM'); } catch (_) {}
      await waitForExit(child, 2000);
    }
    await new Promise(resolve => {
      if (typeof mockServer.closeAllConnections === 'function') mockServer.closeAllConnections();
      mockServer.close(() => resolve());
    });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function runAm10Tests() {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'));
  assert.strictEqual(pkg.version, '3.1.0', `Expected package.json version "3.1.0", got "${pkg.version}"`);

  const livezRes = await req('GET', '/livez');
  assert.strictEqual(livezRes.status, 200, `Expected 200 from /agentmemory/livez, got ${livezRes.status}`);
  assert.strictEqual(livezRes.data && livezRes.data.version, pkg.version, `Expected /livez version "${pkg.version}", got "${livezRes.data && livezRes.data.version}"`);

  const backupPath = path.join(__dirname, 'backup.js');
  const checkRes = spawnSync(process.execPath, ['--check', backupPath], { encoding: 'utf8' });
  assert.strictEqual(checkRes.status, 0, `Expected backup.js --check to pass: ${checkRes.stderr}`);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memcore-am10-backup-'));
  try {
    const { DatabaseSync } = require('node:sqlite');
    const tmpDb = new DatabaseSync(path.join(tmpDir, 'db.sqlite'));
    tmpDb.exec('CREATE TABLE IF NOT EXISTS test_tbl (id INTEGER PRIMARY KEY, val TEXT); INSERT INTO test_tbl (val) VALUES (\'ok\');');
    tmpDb.close();

    const runRes = spawnSync(process.execPath, [backupPath], {
      env: { ...process.env, MEMCORE_DIR: tmpDir },
      encoding: 'utf8'
    });
    assert.strictEqual(runRes.status, 0, `Expected backup.js to exit 0 with MEMCORE_DIR, got ${runRes.status}: ${runRes.stderr}`);
    const backupsDir = path.join(tmpDir, 'backups');
    assert(fs.existsSync(backupsDir), 'Expected backups directory to be created inside MEMCORE_DIR');
    const files = fs.readdirSync(backupsDir).filter(f => f.startsWith('db-backup-') && f.endsWith('.sqlite'));
    assert(files.length === 1, `Expected 1 backup file in MEMCORE_DIR/backups, found ${files.length}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function runAm11ModuleSmokeTest() {
  const expectedExports = [
    ['./src/config.js', ['PORT', 'HOST', 'IS_DAEMON', 'MEMCORE_DIR', 'DB_PATH', 'LOG_FILE', 'VERSION', 'HOOK_IGNORE_TOOLS', 'HOOK_MIN_CONTENT_LEN', 'FAILURE_PATTERN', 'LESSON_RETRY_WINDOW_MS', 'initLogging']],
    ['./src/db.js', ['initDb', 'getDb', 'closeDb', 'prepare', 'resolveSessionId', 'bootstrapRESTSession', 'bootstrapMCPSession']],
    ['./src/embeddings.js', ['embeddingLRUCache', 'getEmbedding', 'encodeEmbedding', 'decodeEmbedding', 'vectorCache', 'cosineSimilarity', 'backfillNullEmbeddings']],
    ['./src/search.js', ['tokenise', 'bm25Rank', 'expandQueryConcepts', 'indexConceptEdges', 'searchMemories', 'searchLessons']],
    ['./src/memories.js', ['saveMemory', 'deleteMemory', 'saveLesson', 'deleteLesson', 'createSlot', 'getSlot', 'replaceSlot', 'appendSlot', 'deleteSlot', 'summarizeSession', 'consolidateDatabase', 'ccrStore', 'ccrRetrieve', 'getCompressionSafetyScore', 'mineFailures', 'buildContextPack', 'exportAll', 'importAll']],
    ['./src/hooks.js', ['processHookEvent', 'updateVerbosityPreference']],
    ['./src/http.js', ['routeHttpRequest', 'isAllowedOrigin', 'isProtectedRoute', 'isAuthorizedRequest', 'createHttpServer']],
    ['./src/mcp.js', ['toolsRegistry', 'executeMcpTool', 'handleMcpRequest', 'attachMcpStdio']],
    ['./src/relay.js', ['checkServerAlive', 'runMcpRelayMode']],
  ];

  for (const [relPath, keys] of expectedExports) {
    const mod = require(relPath);
    assert(mod && typeof mod === 'object', `Expected object export from ${relPath}`);
    for (const key of keys) {
      assert(mod[key] !== undefined, `Expected export "${key}" on ${relPath}`);
    }
  }

  // Verify each module requires cleanly in an isolated child process without touching live db.sqlite
  const isolatedTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memcore-am11-dag-'));
  try {
    const modulesList = expectedExports.map(([relPath]) => relPath);
    const script = [
      `const mods = ${JSON.stringify(modulesList)};`,
      'for (const m of mods) {',
      '  const loaded = require(m);',
      '  if (!loaded || typeof loaded !== "object") throw new Error("Failed loading " + m);',
      '}',
    ].join('\n');
    const res = spawnSync(process.execPath, ['-e', script], {
      cwd: __dirname,
      env: { ...process.env, MEMCORE_DIR: isolatedTmp },
      encoding: 'utf8',
    });
    assert.strictEqual(res.status, 0, `Isolated module require failed: ${res.stderr}`);
    assert(!fs.existsSync(path.join(isolatedTmp, 'db.sqlite')), 'Expected requiring src/*.js not to open db.sqlite');
  } finally {
    fs.rmSync(isolatedTmp, { recursive: true, force: true });
  }
}

async function runViewerDashboardTests(existingProject) {
  const projRes = await req('GET', '/projects');
  assert.strictEqual(projRes.status, 200, `Expected 200 from /projects, got ${projRes.status}`);
  assert(Array.isArray(projRes.data) && projRes.data.includes(existingProject), `Expected /projects to include ${existingProject}`);

  const typePage1 = await req('GET', `/memories?project=${encodeURIComponent(existingProject)}&type=arch&limit=1&offset=0`);
  assert.strictEqual(typePage1.status, 200, `Expected 200 from filtered /memories, got ${typePage1.status}`);
  assert(Array.isArray(typePage1.data) && typePage1.data.length === 1 && typePage1.data[0].type === 'arch', 'Expected 1 arch memory at offset=0');

  const typeEmpty = await req('GET', `/memories?project=${encodeURIComponent(existingProject)}&type=env&limit=5&offset=0`);
  assert.strictEqual(typeEmpty.status, 200);
  assert.strictEqual(typeEmpty.data.length, 0, 'Expected 0 env memories for test project');

  const viewerHtmlRes = await new Promise((resolve, reject) => {
    const request = http.request({ hostname: HOST, port: PORT, path: '/viewer', method: 'GET' }, (res) => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    request.on('error', reject);
    request.end();
  });
  assert.strictEqual(viewerHtmlRes.status, 200, `Expected 200 from GET /viewer, got ${viewerHtmlRes.status}`);
  const html = viewerHtmlRes.body;
  assert(!html.includes('fonts.googleapis.com'), 'Expected no Google Fonts CDN in viewer.html');
  assert(!html.includes('cdnjs.cloudflare.com'), 'Expected no FontAwesome CDN in viewer.html');
  assert(!/\sonclick\s*=/.test(html), 'Expected no inline onclick handlers in viewer.html');
  assert(html.includes('--rounded-full:'), 'Expected --rounded-full CSS variable defined');
  assert(html.includes('@media (max-width:'), 'Expected responsive @media query in viewer.html');
  assert(html.includes('Authorization'), 'Expected Bearer Authorization header support in viewer.html');

  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert(scriptMatch && scriptMatch[1], 'Expected inline <script> block in viewer.html');
  new (require('vm').Script)(scriptMatch[1], { filename: 'viewer.inline.js' });
}

runTests().catch(err => {
  console.error('Test execution error:', err);
  process.exit(1);
});
