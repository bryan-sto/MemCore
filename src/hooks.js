'use strict';

const crypto = require('crypto');
const {
  HOOK_IGNORE_TOOLS,
  HOOK_MIN_CONTENT_LEN,
  FAILURE_PATTERN,
  LESSON_RETRY_WINDOW_MS,
  defaultProject,
  defaultCwd,
} = require('./config.js');
const { prepare, resolveSessionId, setCurrentSessionId } = require('./db.js');
const {
  saveMemory,
  saveLesson,
  createSlot,
  replaceSlot,
  summarizeSession,
} = require('./memories.js');

const _recentToolFailures = new Map(); // tool_name -> { content, timestamp, project }

/** Analyze user prompt for verbosity triggers and update preference rolling score. */
function updateVerbosityPreference(prompt) {
  const p = (prompt || '').toLowerCase();

  const terseKeywords = [
    'shorter', 'terse', 'brief', 'concise', 'be concise', 'caveman',
    'less token', 'less text', 'no explanation', 'cut the chatter',
    'summarize', 'one sentence', 'quick response', 'shorten',
  ];

  const verboseKeywords = [
    'elaborate', 'explain in detail', 'more details', 'verbose',
    'give examples', 'long reply', 'deep dive', 'step by step',
    'thoroughly', 'explain why', 'comprehensive', 'walk me through',
  ];

  const matchTerse = terseKeywords.some(kw => p.includes(kw));
  const matchVerbose = verboseKeywords.some(kw => p.includes(kw));

  if (!matchTerse && !matchVerbose) return;

  let currentScore = 0.5;
  let slotExists = false;
  try {
    const existing = prepare('SELECT content FROM slots WHERE label = ?').get('VERBOSITY_PREFERENCE');
    if (existing && existing.content) {
      slotExists = true;
      const parsed = JSON.parse(existing.content);
      currentScore = parsed.score ?? 0.5;
    }
  } catch (_) {}

  if (!slotExists) {
    try {
      createSlot(
        'VERBOSITY_PREFERENCE',
        JSON.stringify({ score: 0.5, last_updated: new Date().toISOString(), summary: 'balanced' }),
        1048576,
        'Learned user response verbosity preference.',
        1,
        'global'
      );
    } catch (_) {}
  }

  if (matchTerse) {
    currentScore = Math.max(0.0, currentScore - 0.15);
  }
  if (matchVerbose) {
    currentScore = Math.min(1.0, currentScore + 0.15);
  }

  let summary = 'balanced';
  if (currentScore <= 0.35) {
    summary = 'terse';
  } else if (currentScore >= 0.65) {
    summary = 'verbose';
  }

  const newPref = {
    score: Number(currentScore.toFixed(2)),
    last_updated: new Date().toISOString(),
    summary,
    match_terse: matchTerse,
    match_verbose: matchVerbose,
  };

  replaceSlot('VERBOSITY_PREFERENCE', JSON.stringify(newPref));
  console.error(`[VERBOSITY PREFERENCE] Learned preference updated. Score: ${newPref.score} (${newPref.summary})`);
}

/**
 * Process an auto-capture hook event.
 *
 * Supported events:
 *   PostToolUse   - tool_name, tool_args, tool_result (string)
 *   UserPrompt    - prompt (string)
 *   SessionStart  - project, cwd
 *   SessionEnd    - (triggers auto-summarize)
 *   Manual        - content (string), type, concepts, files, project
 */
async function processHookEvent(event, data = {}) {
  console.error(`[HOOK] Event: ${event}`);

  switch (event) {
    case 'PostToolUse': {
      const { tool_name = '', tool_args = {}, tool_result = '', project = '' } = data;

      if (HOOK_IGNORE_TOOLS.has(tool_name)) {
        return { skipped: true, reason: 'tool in ignore list' };
      }
      const resultStr = typeof tool_result === 'string' ? tool_result : JSON.stringify(tool_result);
      if (resultStr.length < HOOK_MIN_CONTENT_LEN) {
        return { skipped: true, reason: 'result too short to be meaningful' };
      }

      const truncated = resultStr.length > 800
        ? resultStr.slice(0, 800) + '... [truncated]'
        : resultStr;

      const content = `[hook:PostToolUse] Tool: ${tool_name}. Result: ${truncated}`;
      const concepts = [tool_name, ...Object.keys(tool_args || {}).slice(0, 3)].join(',');

      const isFailure = FAILURE_PATTERN.test(resultStr);
      const now = Date.now();

      if (isFailure) {
        _recentToolFailures.set(tool_name, { content: truncated, timestamp: now, project });
      } else {
        const prior = _recentToolFailures.get(tool_name);
        if (prior && (now - prior.timestamp) <= LESSON_RETRY_WINDOW_MS) {
          const lessonContent =
            `When using ${tool_name}, a prior attempt failed (${prior.content.slice(0, 200)}) ` +
            `and a subsequent call succeeded (${truncated.slice(0, 200)}). ` +
            'Worth checking what changed between the two calls before repeating the failure.';
          try {
            await saveLesson(lessonContent, `auto-derived from ${tool_name} failure->success`, 0.6, project, concepts);
            console.error(`[HOOK] Auto-derived lesson for ${tool_name} (failure->success within window)`);
          } catch (err) {
            console.error('[HOOK Lesson Derivation Error]', err.message);
          }
          _recentToolFailures.delete(tool_name);
        }
      }

      return await saveMemory(content, 'hook_observation', concepts, '', project, 'tool');
    }

    case 'UserPrompt': {
      const { prompt = '', project = '' } = data;
      if (prompt.length < HOOK_MIN_CONTENT_LEN) return { skipped: true, reason: 'prompt too short' };

      try {
        updateVerbosityPreference(prompt);
      } catch (err) {
        console.error('[Verbosity Learn Error]', err.message);
      }

      return await saveMemory(
        `[hook:UserPrompt] ${prompt.slice(0, 600)}`,
        'user_prompt',
        '',
        '',
        project,
        'user'
      );
    }

    case 'SessionStart': {
      const { project = defaultProject, cwd = defaultCwd } = data;
      const newId = crypto.randomUUID();
      const ts = new Date().toISOString();
      try {
        prepare('UPDATE sessions SET ended_at = ? WHERE project = ? AND cwd = ? AND ended_at IS NULL').run(ts, project, cwd);
      } catch (_) {}
      prepare('INSERT INTO sessions (id, project, cwd, started_at) VALUES (?, ?, ?, ?)').run(newId, project, cwd, ts);
      setCurrentSessionId(newId);
      console.error(`[HOOK] New session: ${newId} (${project})`);
      return { sessionId: newId, project, cwd, started_at: ts };
    }

    case 'SessionEnd': {
      const sid = resolveSessionId(null, data.project, data.cwd);
      const summary = await summarizeSession(sid);
      const ts = new Date().toISOString();
      prepare('UPDATE sessions SET ended_at = ? WHERE id = ? AND ended_at IS NULL').run(ts, sid);
      return { status: 'ended', sessionId: sid, summary_id: summary?.id || null };
    }

    case 'Manual': {
      const { content, type = 'observation', concepts = '', files = '', project = '', source = 'mcp' } = data;
      if (!content) return { error: 'content required for Manual hook event' };
      return await saveMemory(content, type, concepts, files, project, source);
    }

    default:
      return { error: `Unknown hook event: ${event}` };
  }
}

module.exports = {
  processHookEvent,
  updateVerbosityPreference,
};
