/**
 * MemCore Improvements Verification Test (AM-01)
 * Tests:
 * 1. POST /agentmemory/remember omits raw embedding and sets has_embedding === true
 * 2. POST /agentmemory/smart-search items omit embedding
 * 3. GET /agentmemory/memories items omit embedding and include has_embedding (1 or true)
 * 4. GET /agentmemory/export preserves embedding on exported memories
 */

const assert = require('assert');
const http = require('http');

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

function req(method, path, body = null) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const options = {
      hostname: HOST,
      port: PORT,
      path: '/agentmemory' + path,
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {})
      }
    };

    const request = http.request(options, (res) => {
      let resBody = '';
      res.on('data', chunk => { resBody += chunk; });
      res.on('end', () => {
        try {
          const parsed = resBody ? JSON.parse(resBody) : null;
          resolve({ status: res.statusCode, data: parsed });
        } catch (_) {
          resolve({ status: res.statusCode, data: resBody });
        }
      });
    });

    request.on('error', reject);
    if (data) request.write(data);
    request.end();
  });
}

async function runTests() {
  console.log(`--- Starting MemCore AM-01 Improvements Verification (port ${PORT}) ---`);

  const testProject = `am01-test-${Date.now()}`;
  const uniqueContent = `AM-01 embedding strip verification token ${Date.now()} ${Math.random().toString(36).slice(2)}`;
  const createdIds = [];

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
  } catch (err) {
    fail('AM-01 verification failed', err ? (err.stack || err.message || String(err)) : 'Unknown error');
  } finally {
    // Cleanup any test memories created
    for (const id of createdIds) {
      try {
        await req('DELETE', `/memories/${id}`);
      } catch (_) {}
    }
  }

  console.log('\n=============================================');
  console.log(`Results: Passed: ${passed}, Failed: ${failed}`);
  console.log('=============================================');
  process.exit(failed > 0 ? 1 : 0);
}

runTests().catch(err => {
  console.error('Test execution error:', err);
  process.exit(1);
});
