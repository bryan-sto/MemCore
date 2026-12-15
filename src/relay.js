'use strict';

const http = require('http');
const readline = require('readline');
const { PORT, VERSION } = require('./config.js');

let relayReadlineAttached = false;

/** Probe the local REST server's /livez endpoint to see if another instance owns the port. */
function checkServerAlive() {
  return new Promise((resolve) => {
    const req = http.request(
      { hostname: '127.0.0.1', port: PORT, path: '/agentmemory/livez', method: 'GET' },
      (res) => { resolve(res.statusCode === 200); }
    );
    req.on('error', () => resolve(false));
    req.setTimeout(1000, () => { req.destroy(); resolve(false); });
    req.end();
  });
}

function isRetryableRelayError(err) {
  if (!err) return false;
  if (err.code === 'ECONNREFUSED' || err.code === 'ECONNRESET') return true;
  if (Array.isArray(err.errors)) {
    return err.errors.some(e => e && (e.code === 'ECONNREFUSED' || e.code === 'ECONNRESET'));
  }
  return false;
}

async function relayHttpRequest(options, payload, timeoutMs) {
  const sendOnce = () => new Promise((resolve, reject) => {
    let statusCode = 200;
    const r = http.request(options, (res) => {
      statusCode = res.statusCode || 200;
      const chunks = [];
      res.on('data', c => { chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)); });
      res.on('end', () => resolve({ statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    r.on('error', reject);
    r.setTimeout(timeoutMs, () => { r.destroy(); reject(new Error('timeout')); });
    if (payload !== null && payload !== undefined) r.write(payload);
    r.end();
  });

  try {
    return await sendOnce();
  } catch (err) {
    if (isRetryableRelayError(err)) {
      await new Promise(resolve => setTimeout(resolve, 250));
      return await sendOnce();
    }
    throw err;
  }
}

/**
 * Connect this stdio MCP instance to the live REST server via HTTP.
 * All tool calls are proxied through /agentmemory/mcp-call and /agentmemory/tools-list.
 */
async function runMcpRelayMode() {
  if (relayReadlineAttached) return;
  relayReadlineAttached = true;

  console.error(`[MemCore] Port ${PORT} already active - relay mode.`);

  const rl2 = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: false });
  let inFlightCount = 0;
  let stdinClosed = false;
  const maybeExitOnClose = () => {
    if (stdinClosed && inFlightCount === 0) {
      process.exit(0);
    }
  };

  rl2.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let req2;
    try {
      req2 = JSON.parse(trimmed);
    } catch (_) { return; }

    inFlightCount++;
    try {
      const { method, id, params } = req2;

      if (method === 'initialize') {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'memcore', version: VERSION },
          },
        }) + '\n');
        return;
      }
      if (method === 'ping') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: {} }) + '\n');
        return;
      }
      if (method === 'notifications/initialized' || method === 'notifications/cancelled') return;

      if (method === 'tools/list') {
        try {
          const { body } = await relayHttpRequest(
            { hostname: '127.0.0.1', port: PORT, path: '/agentmemory/tools-list', method: 'GET' },
            null,
            3000
          );
          const parsed = JSON.parse(body);
          const tools = Array.isArray(parsed) ? parsed : [];
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: { tools } }) + '\n');
        } catch (e) {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: { tools: [] } }) + '\n');
        }
        return;
      }

      if (method === 'tools/call') {
        const { name, arguments: args } = params || {};
        const payload = JSON.stringify({ name, arguments: args || {} });
        const headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) };
        if (process.env.MEMCORE_API_KEY) {
          headers.Authorization = `Bearer ${process.env.MEMCORE_API_KEY}`;
        }
        try {
          const { statusCode, body } = await relayHttpRequest(
            {
              hostname: '127.0.0.1',
              port: PORT,
              path: '/agentmemory/mcp-call',
              method: 'POST',
              headers,
            },
            payload,
            15000
          );
          const result = JSON.parse(body);
          const isErr = statusCode >= 400 || (result && Boolean(result.error));
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: typeof result === 'string' ? result : JSON.stringify(result, null, 2) }],
              isError: isErr,
            },
          }) + '\n');
        } catch (e) {
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id,
            result: { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true },
          }) + '\n');
        }
        return;
      }

      if (id !== undefined && id !== null) {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id,
          result: {},
        }) + '\n');
      }
    } finally {
      inFlightCount--;
      maybeExitOnClose();
    }
  });

  rl2.on('close', () => {
    stdinClosed = true;
    maybeExitOnClose();
  });

  process.stdin.resume();
}

module.exports = {
  checkServerAlive,
  isRetryableRelayError,
  relayHttpRequest,
  runMcpRelayMode,
};
