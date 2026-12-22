import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { bare } from '../usage.ts';
import type { Adapter } from './index.ts';
import { folders, jsonl } from './logs.ts';

const root = () => process.env.TASKFLOW_CLAUDE_LOGS ?? join(homedir(), '.claude/projects');

export const claude: Adapter = {
  isHere: () => !!process.env.CLAUDECODE,
  implement: ({ model, name, session, resume, prompt }) =>
    ['claude', '--model', model, '--name', name, ...(resume ? ['--resume', session] : ['--session-id', session]), ...(prompt === null ? [] : ['--', prompt])],
  // A plugin's skill is named after the plugin.
  reviewMap: ({ model, name, request, plugin }) => ['claude', '--model', model, '--name', name, ...(plugin ? ['--plugin-dir', plugin] : []), '--', `/review-map:review-map ${request}`],
  ask: ({ model, files, instructions }) => ({
    argv: ['claude', '-p', '--model', model, '--no-session-persistence', '--strict-mcp-config', '--disable-slash-commands', '--tools', 'Read,Grep,Glob', '--output-format', 'json'],
    input: `${files.map((f) => `<file path="${f.path}">\n${f.text}\n</file>`).join('\n\n')}\n\n${instructions}`,
  }),
  // Output that isn't a result is the answer.
  answer: ({ model, stdout, at, ms }) => {
    let r: any;
    try { r = JSON.parse(stdout); } catch { return { text: stdout, usage: null, logs: [] }; }
    if (r?.type !== 'result') return { text: stdout, usage: null, logs: [] };
    const u = r.usage ?? {};
    const t = { input: u.input_tokens ?? 0, output: u.output_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0 };
    return { text: r.result ?? '', logs: [], usage: { at, ms, model: bare(Object.keys(r.modelUsage ?? {})[0] ?? model), turns: r.num_turns ?? 0, ...t, cacheWrite: u.cache_creation_input_tokens ?? 0, cost: r.total_cost_usd ?? null } };
  },
  logLine: (e) => {
    if (e.type === 'user' && !e.isMeta && !e.isSidechain) {
      const parts = e.message?.content;
      return Array.isArray(parts) && parts.some((p) => p.type === 'tool_result') ? null : { prompt: e.timestamp };
    }
    const u = e.message?.usage;
    if (e.type !== 'assistant' || !u || e.message.model === '<synthetic>') return null;
    const write1h = u.cache_creation?.ephemeral_1h_input_tokens ?? 0;
    // One message is logged once per content block, each time with the usage of the whole message.
    return { id: e.message.id, call: { at: e.timestamp, model: e.message.model, known: true, input: u.input_tokens ?? 0, output: u.output_tokens ?? 0,
      cacheRead: u.cache_read_input_tokens ?? 0, write1h, write5m: (u.cache_creation_input_tokens ?? 0) - write1h } };
  },
  logs: (session) => folders(root()).flatMap((d) => [join(d, `${session}.jsonl`), ...jsonl(join(d, session, 'subagents'))].filter(existsSync)),
};
