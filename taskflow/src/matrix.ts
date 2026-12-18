import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from './config.ts';

export const LEVELS = ['low', 'medium', 'high'] as const;
export type Level = (typeof LEVELS)[number];
type Row = { check: string[] } & Record<Level, string[]>;
const matrix: Record<string, Row> = JSON.parse(readFileSync(join(ROOT, 'config/matrix.json'), 'utf8')).categories;

export const CATEGORIES = Object.keys(matrix);

/** What the human review consists of. A sensitive task is reviewed one level up. */
export function reviewFor(category: string, level: Level, sensitive: boolean): { modes: string[]; check: string[] } {
  const row = matrix[category];
  if (!row) throw new Error(`unknown category "${category}" (${CATEGORIES.join(', ')})`);
  if (!LEVELS.includes(level)) throw new Error(`unknown complexity "${level}" (${LEVELS.join(', ')})`);
  const bumped = sensitive ? LEVELS[Math.min(LEVELS.indexOf(level) + 1, 2)] : level;
  let modes = row[bumped];
  // Splitting is about size, so only the task's own level can ask for it.
  if (modes.includes('split') && bumped !== level) modes = ['review-map'];
  const check = sensitive ? [...row.check, 'authorization, money and data-loss paths'] : row.check;
  return { modes, check };
}
