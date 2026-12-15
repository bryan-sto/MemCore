'use strict';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

let passed = 0;
let failed = 0;

function pass(name, detail = '') {
  passed++;
  console.log(`[PASS] ${name}${detail ? ' - ' + detail : ''}`);
}

function fail(name, err) {
  failed++;
  console.error(`[FAIL] ${name}:`, err && err.stack ? err.stack : err);
}

async function testAm1LogRotation() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memcore-am1-'));
  try {
    const script = `
      const { initLogging } = require('./src/config.js');
      initLogging();
      for (let i = 0; i < 25; i++) {
        console.error('log-line-' + i + '-' + 'x'.repeat(20));
      }
      console.error('FINAL_LOG_LINE');
    `;
    const res = spawnSync(process.execPath, ['-e', script], {
      cwd: __dirname,
      env: {
        ...process.env,
        MEMCORE_DIR: tmpDir,
        MEMCORE_LOG_MAX_BYTES: '256',
      },
      encoding: 'utf8',
    });

    assert.strictEqual(res.status, 0, `Expected exit 0, got ${res.status}. stderr: ${res.stderr}`);
    const logPath = path.join(tmpDir, 'memcore.log');
    const rotatedPath = path.join(tmpDir, 'memcore.log.1');
    assert(fs.existsSync(rotatedPath), 'Expected memcore.log.1 to exist after rotation');
    assert(fs.existsSync(logPath), 'Expected memcore.log to exist after rotation');
    const logContent = fs.readFileSync(logPath, 'utf8');
    assert(logContent.includes('FINAL_LOG_LINE'), 'Expected latest line in active memcore.log');
    pass('AM-1: Windows-safe log rotation succeeds without stream crash');
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function httpJson(port, method, reqPath, body = null, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(payload !== null ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...extraHeaders,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        try {
          resolve({ status: res.statusCode, data: text ? JSON.parse(text) : null });
        } catch (_) {
          resolve({ status: res.statusCode, data: text });
        }
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function waitForLivez(port, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await httpJson(port, 'GET', '/agentmemory/livez');
      if (res.status === 200) return;
    } catch (_) {}
    await new Promise(r => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for livez on port ${port}`);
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
      reject(new Error(`Child exited prematurely with code ${code}`));
    };

    const cleanup = () => {
      clearTimeout(timer);
      child.stdout.off('data', onData);
      child.off('exit', onExit);
    };

    child.stdout.on('data', onData);
    child.on('exit', onExit);
    for (const r of requests) {
      child.stdin.write(JSON.stringify(r) + '\n');
    }
  });
}

async function testAm2McpCallAuthAndRelay() {
  const port = await getFreePort();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memcore-am2-'));
  const apiKey = 'test-secret-key';
  const env = {
    ...process.env,
    MEMCORE_PORT: String(port),
    MEMCORE_DIR: tmpDir,
    MEMCORE_API_KEY: apiKey,
  };
  let primary = null;
  let relay = null;

  try {
    primary = spawn(process.execPath, [path.join(__dirname, 'index.js'), '--daemon'], {
      cwd: tmpDir,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    await waitForLivez(port);

    const unauth = await httpJson(port, 'POST', '/agentmemory/mcp-call', {
      name: 'memory_export',
      arguments: {},
    });
    assert.strictEqual(unauth.status, 401, `Expected 401 without Bearer token, got ${unauth.status}`);

    const auth = await httpJson(
      port,
      'POST',
      '/agentmemory/mcp-call',
      { name: 'memory_export', arguments: {} },
      { Authorization: `Bearer ${apiKey}` }
    );
    assert.strictEqual(auth.status, 200, `Expected 200 with Bearer token, got ${auth.status}`);

    relay = spawn(process.execPath, [path.join(__dirname, 'index.js')], {
      cwd: tmpDir,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const responses = await sendMcpRequests(relay, [
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'am2-test', version: '1.0' } },
      },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'memory_diagnose', arguments: {} } },
    ]);

    const diagRes = responses.get(2);
    assert(diagRes && diagRes.result && !diagRes.result.isError, 'Expected relay memory_diagnose to succeed');
    const payload = JSON.parse(diagRes.result.content[0].text);
    assert.strictEqual(payload.status, 'healthy', `Expected healthy status, got ${payload.status}`);

    relay.stdin.end();
    await waitForExit(relay);
    pass('AM-2: /agentmemory/mcp-call requires Bearer auth and relay forwards MEMCORE_API_KEY');
  } finally {
    if (relay && relay.exitCode === null) {
      try { relay.kill('SIGTERM'); } catch (_) {}
      await waitForExit(relay, 2000);
    }
    if (primary && primary.exitCode === null) {
      try { primary.kill('SIGTERM'); } catch (_) {}
      await waitForExit(primary, 3000);
    }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
}

async function testAm3EmbeddingRetryAfterTransientFailure() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memcore-am3-'));
  try {
    const script = `
      const assert = require('assert');
      const Module = require('module');
      const origLoad = Module._load;
      let calls = 0;
      Module._load = function (request, parent, isMain) {
        if (request === '@xenova/transformers' || request.includes('@xenova')) {
          return {
            pipeline: async () => {
              calls++;
              if (calls === 1) {
                throw new Error('transient download failure');
              }
              return async () => ({ data: new Float32Array([1, 0, 0]) });
            },
            env: { backends: { onnx: { wasm: {} } } },
          };
        }
        return origLoad.apply(this, arguments);
      };

      (async () => {
        const { getEmbedding } = require('./src/embeddings.js');
        const first = await getEmbedding('first call');
        assert.strictEqual(first, null, 'Expected null on transient init failure');
        const second = await getEmbedding('second call');
        assert(second instanceof Float32Array && second.length === 3, 'Expected Float32Array on retry');
      })().catch((err) => {
        console.error(err);
        process.exit(1);
      });
    `;

    const res = spawnSync(process.execPath, ['-e', script], {
      cwd: __dirname,
      env: { ...process.env, MEMCORE_DIR: tmpDir },
      encoding: 'utf8',
    });
    assert.strictEqual(res.status, 0, `Expected exit 0, got ${res.status}. stderr: ${res.stderr}`);
    pass('AM-3: getEmbedding recovers after a transient pipeline init failure');
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
}

async function testAm4Utf8ChunkSplitting() {
  const port = await getFreePort();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memcore-am4-'));
  const env = {
    ...process.env,
    MEMCORE_PORT: String(port),
    MEMCORE_DIR: tmpDir,
  };
  let primary = null;
  let mockServer = null;

  try {
    primary = spawn(process.execPath, [path.join(__dirname, 'index.js'), '--daemon'], {
      cwd: tmpDir,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    await waitForLivez(port);

    // 1. Split a 4-byte UTF-8 character across two TCP chunks to POST /agentmemory/ccr/store
    const multiByteText = 'prefix-' + '🚀'.repeat(40) + '-日本語-' + '🚀'.repeat(40);
    const ref = `utf8-test-${Date.now()}`;
    const bodyBuf = Buffer.from(JSON.stringify({ ref, original: multiByteText, source_tool: 'test' }), 'utf8');
    // Find an index inside a multi-byte sequence (high bit set and continuation byte 0x80..0xBF)
    let splitIdx = Math.floor(bodyBuf.length / 2);
    while (splitIdx < bodyBuf.length - 1 && (bodyBuf[splitIdx] & 0xc0) !== 0x80) {
      splitIdx++;
    }
    assert((bodyBuf[splitIdx] & 0xc0) === 0x80, 'Expected to locate a UTF-8 continuation byte for split');

    await new Promise((resolve, reject) => {
      const sock = net.connect(port, '127.0.0.1', () => {
        const headers =
          `POST /agentmemory/ccr/store HTTP/1.1\r\n` +
          `Host: 127.0.0.1:${port}\r\n` +
          `Content-Type: application/json\r\n` +
          `Content-Length: ${bodyBuf.length}\r\n` +
          `Connection: close\r\n\r\n`;
        sock.write(headers);
        sock.write(bodyBuf.subarray(0, splitIdx));
        setTimeout(() => {
          sock.write(bodyBuf.subarray(splitIdx));
        }, 30);
      });
      const respChunks = [];
      sock.on('data', c => respChunks.push(c));
      sock.on('end', () => {
        try {
          const respText = Buffer.concat(respChunks).toString('utf8');
          assert(respText.startsWith('HTTP/1.1 201'), `Expected 201 from /ccr/store, got: ${respText}`);
          resolve();
        } catch (err) {
          reject(err);
        }
      });
      sock.on('error', reject);
    });

    const retrieved = await httpJson(port, 'GET', `/agentmemory/ccr/retrieve?ref=${encodeURIComponent(ref)}`);
    assert.strictEqual(retrieved.status, 200, `Expected 200 on retrieve, got ${retrieved.status}`);
    assert.strictEqual(retrieved.data.original, multiByteText, 'Expected exact UTF-8 round-trip without \\uFFFD corruption in http.js');

    // 2. Test relayHttpRequest splitting a multi-byte UTF-8 response across chunks
    const { relayHttpRequest } = require('./src/relay.js');
    const respBuf = Buffer.from(JSON.stringify({ text: multiByteText }), 'utf8');
    let respSplit = Math.floor(respBuf.length / 2);
    while (respSplit < respBuf.length - 1 && (respBuf[respSplit] & 0xc0) !== 0x80) {
      respSplit++;
    }

    const mockPort = await getFreePort();
    mockServer = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write(respBuf.subarray(0, respSplit));
      setTimeout(() => {
        res.end(respBuf.subarray(respSplit));
      }, 30);
    });
    await new Promise(resolve => mockServer.listen(mockPort, '127.0.0.1', resolve));

    const relayRes = await relayHttpRequest(
      { hostname: '127.0.0.1', port: mockPort, path: '/test', method: 'GET' },
      null,
      5000
    );
    const parsedRelay = JSON.parse(relayRes.body);
    assert.strictEqual(parsedRelay.text, multiByteText, 'Expected exact UTF-8 round-trip without \\uFFFD corruption in relay.js');

    pass('AM-4: UTF-8 multi-byte characters survive chunk splits in http.js and relay.js');
  } finally {
    if (mockServer) {
      try { mockServer.close(); } catch (_) {}
    }
    if (primary && primary.exitCode === null) {
      try { primary.kill('SIGTERM'); } catch (_) {}
      await waitForExit(primary, 3000);
    }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
}

async function testAm5MalformedUrlNanParamsAndHookNull() {
  const port = await getFreePort();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memcore-am5-'));
  const env = {
    ...process.env,
    MEMCORE_PORT: String(port),
    MEMCORE_DIR: tmpDir,
  };
  let primary = null;

  try {
    primary = spawn(process.execPath, [path.join(__dirname, 'index.js'), '--daemon'], {
      cwd: tmpDir,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    await waitForLivez(port);

    // 1. Malformed URL should return 400 and NOT crash the server
    const malformedResp = await new Promise((resolve, reject) => {
      const sock = net.connect(port, '127.0.0.1', () => {
        sock.write('GET //:80/agentmemory/livez HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
      });
      const chunks = [];
      sock.on('data', c => chunks.push(c));
      sock.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      sock.on('error', reject);
    });
    assert(malformedResp.startsWith('HTTP/1.1 400'), `Expected 400 for malformed URL, got: ${malformedResp}`);
    const liveAfter = await httpJson(port, 'GET', '/agentmemory/livez');
    assert.strictEqual(liveAfter.status, 200, 'Expected server to remain alive after malformed URL');

    // 2. ?hours=abc should return 200 (not 500 RangeError)
    const histRes = await httpJson(port, 'GET', '/agentmemory/command/history?hours=abc');
    assert.strictEqual(histRes.status, 200, `Expected 200 for ?hours=abc, got ${histRes.status}`);

    // 3. ?limit=abc should clamp to fallback instead of LIMIT NULL
    const topics = [
      'PostgreSQL vacuum tuning for high write workloads',
      'Redis cluster slot migration checklist during failover',
      'Kubernetes readiness probe backoff configuration',
    ];
    for (const content of topics) {
      const r = await httpJson(port, 'POST', '/agentmemory/remember', {
        content,
        type: 'observation',
        project: 'am5-proj',
      });
      assert.strictEqual(r.status, 201);
    }
    const memListRes = await httpJson(port, 'GET', '/agentmemory/memories?limit=abc&project=am5-proj');
    assert.strictEqual(memListRes.status, 200, `Expected 200 for ?limit=abc, got ${memListRes.status}`);
    assert(Array.isArray(memListRes.data) && memListRes.data.length === 3, 'Expected 3 memories back');

    // 4. auto-capture.js with "null" and "123" stdin must exit 0
    for (const stdinPayload of ['null', '123']) {
      const hookRes = spawnSync(process.execPath, [path.join(__dirname, 'hooks', 'auto-capture.js')], {
        input: stdinPayload,
        env: { ...process.env, MEMCORE_PORT: '9' },
        encoding: 'utf8',
      });
      assert.strictEqual(hookRes.status, 0, `Expected auto-capture.js to exit 0 for ${stdinPayload}, got ${hookRes.status}: ${hookRes.stderr}`);
    }

    pass('AM-5: Malformed URL returns 400, NaN query params clamp safely, and hook handles null JSON');
  } finally {
    if (primary && primary.exitCode === null) {
      try { primary.kill('SIGTERM'); } catch (_) {}
      await waitForExit(primary, 3000);
    }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
}

async function run() {
  const tests = [
    ['AM-1', testAm1LogRotation],
    ['AM-2', testAm2McpCallAuthAndRelay],
    ['AM-3', testAm3EmbeddingRetryAfterTransientFailure],
    ['AM-4', testAm4Utf8ChunkSplitting],
    ['AM-5', testAm5MalformedUrlNanParamsAndHookNull],
  ];

  for (const [name, fn] of tests) {
    try {
      await fn();
    } catch (err) {
      fail(name, err);
    }
  }

  console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

run();
