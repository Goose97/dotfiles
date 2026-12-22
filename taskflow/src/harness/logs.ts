import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export const jsonl = (dir: string) => (existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.jsonl')).map((f) => join(dir, f)) : []);
/** Harnesses name a session's folder after the worktree, each its own way, so look in all. */
export const folders = (root: string) => (existsSync(root) ? readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => join(root, e.name)) : []);
