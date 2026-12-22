import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Adapter } from './index.ts';
import { folders, jsonl } from './logs.ts';

const root = () => process.env.TASKFLOW_PI_LOGS ?? join(homedir(), '.pi/agent/sessions');

export const pi: Adapter = {
  title: 'pi',
  guide: `Your bash tool waits for every command. Where the skill says to run something in the background, use the
\`taskflow_background\` tool, with the arguments after \`taskflow\`. It returns at once, and the command's output arrives later as
a message that wakes you, so end your turn there. Start the UI with bash and \`--detach\` added instead: it never exits.

If that tool is missing (\`install.sh\` adds it), run \`start\`, \`gate\`, \`check\` and \`ai-review\` in the foreground, run \`wait\` in the
foreground with \`--minutes 10\` and wait again after acting on it, and tell the user that Esc stops the wait.`,
  isHere: () => process.env.PI_CODING_AGENT === 'true',
  implement: ({ model, name, session, worktree, prompt }) => {
    // --session-id both creates and resumes. --no-approve skips the trust prompt a new worktree would get for project
    // files; pi doesn't look in .claude/skills, so the repo's skills are passed by hand.
    const skills = ['.claude/skills', '.agents/skills'].filter((d) => existsSync(join(worktree, d))).flatMap((d) => ['--skill', d]);
    return ['pi', '--model', model, '--name', name, '--session-id', session, '--no-approve', ...skills, ...(prompt === null ? [] : ['--', prompt])];
  },
  ask: ({ model, files, instructions, sessions }) => ({
    argv: ['pi', '-p', '--session-dir', sessions, '--no-skills', '--no-mcp', '--no-approve', '--model', model, '--tools', 'read,grep,find,ls', ...files.map((f) => `@${f.path}`), instructions],
  }),
  // pi reports its usage only in a session log.
  answer: ({ stdout, sessions }) => ({ text: stdout, usage: null,
    logs: (readdirSync(sessions, { recursive: true }) as string[]).filter((f) => f.endsWith('.jsonl')).map((f) => readFileSync(join(sessions, f), 'utf8')) }),
  logLine: (e) => {
    if (e.type !== 'message') return null;
    const m = e.message;
    if (m?.role === 'user') return { prompt: e.timestamp };
    if (m?.role !== 'assistant' || !m.usage) return null;
    // The Antigravity bridge puts the tokens of a whole run on the message that ends it. What it says before that is a
    // partial count, so a run that was cut short has none we can use.
    const known = m.provider !== 'antigravity' || (m.stopReason === 'stop' && m.usage.input + m.usage.output > 0);
    const u = known ? m.usage : { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    return { id: e.id, call: { at: e.timestamp, model: m.model, known, input: u.input, output: u.output, cacheRead: u.cacheRead, write5m: u.cacheWrite, write1h: 0 } };
  },
  logs: (session) => folders(root()).flatMap(jsonl).filter((f) => f.includes(session)),
};
