'use strict';

const readline = require('readline');
const { VERSION, IS_DAEMON, defaultProject } = require('./config.js');
const { prepare, resolveSessionId } = require('./db.js');
const { searchMemories, searchLessons } = require('./search.js');
const {
  saveMemory,
  deleteMemory,
  saveLesson,
  deleteLesson,
  createSlot,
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
} = require('./memories.js');
const { processHookEvent } = require('./hooks.js');

const toolsRegistry = [
  {
    name: 'memory_save',
    description: 'Save an important insight, decision, bug, or pattern to long-term memory.',
    inputSchema: {
      type: 'object',
      properties: {
        content:  { type: 'string', description: 'The insight or decision text to save.' },
        type:     { type: 'string', description: 'Memory type: observation | decision | bug | convention | arch | env' },
        concepts: { type: 'string', description: 'Comma-separated concept tags for search and graph expansion.' },
        files:    { type: 'string', description: 'Comma-separated relative file paths referenced.' },
        project:  { type: 'string', description: 'Project name. Defaults to cwd folder name.' },
        source:   { type: 'string', description: 'The source agent or tool (e.g. claude, gemini, pyrtk).' },
      },
      required: ['content'],
    },
  },
  {
    name: 'memory_smart_search',
    description: 'Hybrid search: FTS5 + BM25 re-ranking + concept-graph expansion. Finds memories even when query words differ from saved terms.',
    inputSchema: {
      type: 'object',
      properties: {
        query:   { type: 'string', description: 'Search query text.' },
        project: { type: 'string', description: 'Restrict to this project.' },
        limit:   { type: 'number', description: 'Max results (default 5).' },
      },
      required: ['query'],
    },
  },
  {
    name: 'memory_recall',
    description: 'Recall past session observations. Supports token_budget to stay within context limits.',
    inputSchema: {
      type: 'object',
      properties: {
        query:        { type: 'string', description: 'Topic to recall.' },
        limit:        { type: 'number', description: 'Max results (default 10).' },
        project:      { type: 'string', description: 'Filter by project.' },
        token_budget: { type: 'number', description: 'Approx token cap; trims results to fit.' },
      },
      required: ['query'],
    },
  },
  {
    name: 'memory_forget',
    description: 'Delete a specific memory by its UUID. Use when a saved memory is wrong or outdated.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'UUID of the memory to delete.' } },
      required: ['id'],
    },
  },
  {
    name: 'memory_sessions',
    description: 'List all session metadata (IDs, projects, timestamps, cwd).',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'memory_lesson_save',
    description: 'Save a lesson learned. Repeated saves of the same lesson increase its confidence score.',
    inputSchema: {
      type: 'object',
      properties: {
        content:    { type: 'string', description: 'The lesson text.' },
        context:    { type: 'string', description: 'Code snippet or scenario context.' },
        confidence: { type: 'number', description: 'Confidence increment (default 1.0).' },
        project:    { type: 'string', description: 'Project name.' },
        tags:       { type: 'string', description: 'Comma-separated tags.' },
      },
      required: ['content'],
    },
  },
  {
    name: 'memory_lesson_recall',
    description: 'Search lessons by topic. Uses BM25 + concept expansion. Returns by confidence.',
    inputSchema: {
      type: 'object',
      properties: {
        query:         { type: 'string', description: 'Topic to search.' },
        project:       { type: 'string', description: 'Filter by project.' },
        minConfidence: { type: 'number', description: 'Minimum confidence threshold.' },
        limit:         { type: 'number', description: 'Max results.' },
      },
      required: ['query'],
    },
  },
  {
    name: 'memory_lesson_delete',
    description: 'Delete a lesson by its numeric ID.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'number', description: 'Numeric ID of the lesson.' } },
      required: ['id'],
    },
  },
  {
    name: 'memory_slot_create',
    description: 'Create a persistent named memory slot with optional size limit.',
    inputSchema: {
      type: 'object',
      properties: {
        label:       { type: 'string',  description: 'Slot name (key).' },
        content:     { type: 'string',  description: 'Initial content.' },
        sizeLimit:   { type: 'number',  description: 'Max bytes (default 1MB).' },
        description: { type: 'string',  description: 'Human-readable description.' },
        pinned:      { type: 'boolean', description: 'Pin to top of list.' },
        scope:       { type: 'string',  description: "'global' or 'project'." },
      },
      required: ['label'],
    },
  },
  {
    name: 'memory_slot_get',
    description: 'Read a single memory slot by label.',
    inputSchema: {
      type: 'object',
      properties: { label: { type: 'string' } },
      required: ['label'],
    },
  },
  {
    name: 'memory_slot_replace',
    description: 'Overwrite a slot with new content. Enforces the slot size limit.',
    inputSchema: {
      type: 'object',
      properties: {
        label:   { type: 'string', description: 'Slot label.' },
        content: { type: 'string', description: 'New content.' },
      },
      required: ['label', 'content'],
    },
  },
  {
    name: 'memory_slot_append',
    description: 'Append text to an existing slot without overwriting its current content. Enforces the slot size limit.',
    inputSchema: {
      type: 'object',
      properties: {
        label: { type: 'string', description: 'Slot label.' },
        text:  { type: 'string', description: 'Text to append.' },
      },
      required: ['label', 'text'],
    },
  },
  {
    name: 'memory_slot_list',
    description: 'List all memory slots (pinned first).',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'memory_slot_delete',
    description: 'Delete a memory slot permanently.',
    inputSchema: {
      type: 'object',
      properties: { label: { type: 'string' } },
      required: ['label'],
    },
  },
  {
    name: 'memory_consolidate',
    description: 'Runs incremental DB vacuum to compact deleted space.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'memory_diagnose',
    description: 'Returns row counts across all tables plus DB health info.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'memory_reflect',
    description: 'Summarises memory count and top concepts for a project via the concept graph.',
    inputSchema: {
      type: 'object',
      properties: { project: { type: 'string' } },
    },
  },
  {
    name: 'memory_export',
    description: 'Export full database (memories, lessons, slots, concept graph) as a JSON snapshot.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'memory_session_summarize',
    description: 'Auto-summarize the current (or specified) session into a compact session_summary memory. Call at end of session for best recall in future sessions.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'Session to summarize. Defaults to current session.' },
      },
    },
  },
  {
    name: 'memory_hook',
    description: 'Fire a lifecycle hook event through MCP (use when no HTTP hook runner is available). Events: PostToolUse | UserPrompt | SessionStart | SessionEnd | Manual.',
    inputSchema: {
      type: 'object',
      properties: {
        event:       { type: 'string', description: 'Hook event name.' },
        tool_name:   { type: 'string', description: 'For PostToolUse: the tool that ran.' },
        tool_result: { type: 'string', description: 'For PostToolUse: the result text.' },
        tool_args:   { type: 'object', description: 'For PostToolUse: the arguments.' },
        prompt:      { type: 'string', description: 'For UserPrompt: the prompt text.' },
        content:     { type: 'string', description: 'For Manual: the content to save.' },
        type:        { type: 'string', description: 'For Manual: memory type.' },
        concepts:    { type: 'string', description: 'For Manual: concept tags.' },
        project:     { type: 'string', description: 'Project name.' },
      },
      required: ['event'],
    },
  },
  {
    name: 'memory_ccr_store',
    description: 'Store a raw payload in the CCR cache, returning a compact reference key.',
    inputSchema: {
      type: 'object',
      properties: {
        ref:         { type: 'string', description: 'The unique reference key (e.g. SHA-256 hash or UUID).' },
        original:    { type: 'string', description: 'The raw, original payload text/data.' },
        ttl_seconds: { type: 'number', description: 'TTL in seconds (default 86400 / 24 hours).' },
        source_tool: { type: 'string', description: 'Name of the tool that produced this payload.' },
      },
      required: ['ref', 'original'],
    },
  },
  {
    name: 'memory_ccr_retrieve',
    description: 'Retrieve a raw payload from the CCR cache by its reference key.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: 'The unique reference key.' },
      },
      required: ['ref'],
    },
  },
  {
    name: 'memory_compression_safety',
    description: 'Calculate the recency-weighted compression-safety score for a memory or CCR cache key. High score means "hot" (do not compress).',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'The memory UUID or CCR cache reference key.' },
      },
      required: ['id'],
    },
  },
  {
    name: 'memory_mine_failures',
    description: 'Query database logs for tool execution errors and failures to help the agent distill failure-pattern mitigations.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Filter by project name.' },
        limit:   { type: 'number', description: 'Max failures to retrieve (default 10).' },
      },
    },
  },
  {
    name: 'memory_context_pack',
    description: 'Generate a structured, token-budgeted context injection block (active goals, latest session summary, top conventions, and learned lessons) for prompt priming.',
    inputSchema: {
      type: 'object',
      properties: {
        project:      { type: 'string', description: 'Target project name.' },
        token_budget: { type: 'number', description: 'Max token budget for context pack (default 1500 tokens / ~6000 chars).' },
      },
    },
  },
];

/** Execute an MCP tool by name with arguments. */
async function executeMcpTool(name, args) {
  console.error(`[MCP] ${name}`);
  switch (name) {
    case 'memory_save':
      return await saveMemory(args.content, args.type, args.concepts, args.files, args.project, args.source);
    case 'memory_ccr_store':
      return ccrStore(args.ref, args.original, args.ttl_seconds, args.source_tool);
    case 'memory_ccr_retrieve':
      return ccrRetrieve(args.ref);
    case 'memory_compression_safety':
      return getCompressionSafetyScore(args.id);
    case 'memory_mine_failures':
      return mineFailures(args.project, args.limit);
    case 'memory_smart_search':
      return await searchMemories(args.query, args.limit || 5, args.project, 0);
    case 'memory_recall':
      return await searchMemories(args.query, args.limit || 10, args.project, args.token_budget || 0);
    case 'memory_forget':
      return { success: deleteMemory(args.id), id: args.id };
    case 'memory_sessions':
      return prepare('SELECT * FROM sessions ORDER BY started_at DESC').all();
    case 'memory_lesson_save':
      return saveLesson(args.content, args.context, args.confidence, args.project, args.tags);
    case 'memory_lesson_recall':
      return searchLessons(args.query, args.project, args.minConfidence || 0.0, args.limit || 5);
    case 'memory_lesson_delete':
      return { success: deleteLesson(args.id), id: args.id };
    case 'memory_slot_create':
      return createSlot(args.label || args.name || '', args.content, args.sizeLimit, args.description, args.pinned, args.scope);
    case 'memory_slot_get': {
      const label = args.label || args.name || '';
      const s = prepare('SELECT * FROM slots WHERE label = ?').get(label);
      return s || { error: `Slot '${label}' not found.` };
    }
    case 'memory_slot_replace':
      return replaceSlot(args.label || args.name || '', args.content);
    case 'memory_slot_append':
      return appendSlot(args.label || args.name || '', args.text);
    case 'memory_slot_list':
      return prepare('SELECT * FROM slots ORDER BY pinned DESC, label ASC').all();
    case 'memory_slot_delete': {
      const label = args.label || args.name || '';
      return { success: deleteSlot(label), label };
    }
    case 'memory_consolidate':
      return consolidateDatabase();
    case 'memory_diagnose':
      return {
        status: 'healthy',
        version: VERSION,
        active_session: resolveSessionId(null, args.project),
        stats: {
          active_sessions: prepare('SELECT count(*) as c FROM sessions WHERE ended_at IS NULL').get().c,
          total_sessions:  prepare('SELECT count(*) as c FROM sessions').get().c,
          sessions:        prepare('SELECT count(*) as c FROM sessions').get().c,
          memories:        prepare('SELECT count(*) as c FROM memories').get().c,
          observations:    prepare('SELECT count(*) as c FROM observations').get().c,
          lessons:         prepare('SELECT count(*) as c FROM lessons').get().c,
          slots:           prepare('SELECT count(*) as c FROM slots').get().c,
          concept_edges:   prepare('SELECT count(*) as c FROM concept_edges').get().c,
        },
      };
    case 'memory_reflect': {
      const proj = args.project || defaultProject;
      const count = prepare('SELECT count(*) as c FROM memories WHERE project = ?').get(proj).c;
      const edges = prepare('SELECT concept_a, concept_b, weight FROM concept_edges WHERE project = ? ORDER BY weight DESC LIMIT 15').all(proj);
      const freq = {};
      edges.forEach(e => {
        freq[e.concept_a] = (freq[e.concept_a] || 0) + e.weight;
        freq[e.concept_b] = (freq[e.concept_b] || 0) + e.weight;
      });
      const topConcepts = Object.entries(freq).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([k]) => k);
      return {
        project: proj,
        memory_count: count,
        top_concepts: topConcepts,
        concept_edges: edges.length,
        message: `${count} memories in ${proj}. Graph top concepts: ${topConcepts.join(', ')}`,
      };
    }
    case 'memory_export':
      return exportAll();
    case 'memory_session_summarize': {
      const sid = resolveSessionId(args.session_id, args.project);
      const summary = await summarizeSession(sid);
      return summary || { message: 'No memories to summarize for this session.' };
    }
    case 'memory_hook':
      return await processHookEvent(args.event, args);
    case 'memory_context_pack':
      return buildContextPack(args.project, args.token_budget);
    default:
      throw new Error(`Unknown tool: '${name}'`);
  }
}

/** Handle a single parsed MCP JSON-RPC request object. */
async function handleMcpRequest(req) {
  const { method, params, id } = req;

  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'memcore', version: VERSION },
      },
    };
  }
  if (method === 'tools/list') {
    return { jsonrpc: '2.0', id, result: { tools: toolsRegistry } };
  }
  if (method === 'tools/call') {
    const { name, arguments: args } = params;
    try {
      const result = await executeMcpTool(name, args || {});
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        },
      };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: `Error: ${err.message}` }],
          isError: true,
        },
      };
    }
  }
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };

  if (id !== undefined && id !== null) {
    return { jsonrpc: '2.0', id, result: {} };
  }
  return null;
}

let mcpReadlineAttached = false;

/** Attach JSON-RPC stdio listener and wire termination signals to onShutdown. */
function attachMcpStdio(onShutdown) {
  if (mcpReadlineAttached) return;
  mcpReadlineAttached = true;

  const triggerShutdown = typeof onShutdown === 'function'
    ? onShutdown
    : () => process.exit(0);

  let inFlightMcp = 0;
  let mcpStdinClosed = false;

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: false });
  rl.on('line', async line => {
    const trimmed = line.trim();
    if (!trimmed) return;
    inFlightMcp++;
    try {
      const response = await handleMcpRequest(JSON.parse(trimmed));
      if (response) process.stdout.write(JSON.stringify(response) + '\n');
    } catch (err) {
      console.error('[MCP parse error]', err.message);
    } finally {
      inFlightMcp--;
      if (mcpStdinClosed && inFlightMcp === 0 && !IS_DAEMON) {
        triggerShutdown('stdin_closed');
      }
    }
  });
  rl.on('close', () => {
    mcpStdinClosed = true;
    if (IS_DAEMON) {
      console.error('[MemCore] stdin closed in --daemon mode; keeping REST server alive.');
      return;
    }
    if (inFlightMcp === 0) {
      triggerShutdown('stdin_closed');
    }
  });

  process.on('SIGTERM', () => triggerShutdown('SIGTERM'));
  process.on('SIGINT', () => triggerShutdown('SIGINT'));
}

module.exports = {
  toolsRegistry,
  executeMcpTool,
  handleMcpRequest,
  attachMcpStdio,
};
