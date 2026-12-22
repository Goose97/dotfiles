import type { Usage } from '../usage.ts';
import { claude } from './claude.ts';
import { pi } from './pi.ts';

/** The program an agent runs in. An adapter builds its command lines and reads what it says about usage; hooks decide where it runs. */
export type Adapter = {
  /** Whether this command runs under it, from the variables it sets for its shell commands. */
  isHere: () => boolean;
  /** Starts an implementer's session, or resumes it. With a null prompt it just waits there. */
  implement: (x: { model: string; name: string; session: string; resume: boolean; worktree: string; prompt: string | null }) => string[];
  /** Runs the review-map skill for the human. `plugin` is a copy of the plugin to use instead of an installed one. */
  reviewMap: (x: { model: string; name: string; request: string; plugin?: string }) => string[];
  /** One question with read-only tools, no skills, MCP servers or kept session. `sessions` is a folder for its logs, removed afterwards. */
  ask: (x: { model: string; files: { path: string; text: string }[]; instructions: string; sessions: string }) => { argv: string[]; input?: string };
  /** The answer in what `ask` printed, and its usage: said there, or in session logs to parse. */
  answer: (x: { model: string; stdout: string; sessions: string; at: string; ms: number }) => { text: string; usage: Usage | null; logs: string[] };
  /** One entry of a session log: a prompt, a model's message, or nothing of interest. */
  logLine: (e: any) => LogLine | null;
  /** The log files of a session, with those of its subagents. */
  logs: (session: string) => string[];
};
export type Tokens = { input: number; output: number; cacheRead: number; write5m: number; write1h: number };
export type Call = Tokens & { at: string; model: string; known: boolean };
export type LogLine = { prompt: string } | { id: string; call: Call };

const adapters = { claude, pi };
export type Harness = keyof typeof adapters;
export const HARNESSES = Object.keys(adapters) as Harness[];
export const harness = (name: Harness): Adapter => adapters[name];
/** The harness this command runs under. pi first: it can be started from a shell that Claude Code opened. */
export const currentHarness = (): Harness | undefined => (['pi', 'claude'] as const).find((h) => adapters[h].isHere());
