import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { run } from './sh.ts';

const cache = new Map<string, { at: number; files: string[] }>();
function repoFiles(root: string): string[] {
  const hit = cache.get(root);
  if (hit && Date.now() - hit.at < 15_000) return hit.files;
  const files = run('git', ['ls-files', '-co', '--exclude-standard', '-z'], root).split('\0').filter(Boolean);
  cache.set(root, { at: Date.now(), files });
  return files;
}

/**
 * Finds the file paths written as `code` in a document, and what to copy for each: the full path when it is
 * clear which file is meant, otherwise the path as written. Specs often shorten paths to inside a package.
 */
export function pathsIn(markdown: string, root: string, files = repoFiles(root)): Record<string, string> {
  const out: Record<string, string> = {};
  const spans = new Set([...markdown.replace(/^\s*```[\s\S]*?^\s*```/gm, '').matchAll(/`([^`\n]+)`/g)].map((m) => m[1].trim()));
  const named = [...spans].map((s) => s.replace(/\/$/, '')).filter((s) => s.includes('/'));
  for (const span of spans) {
    const [, path, line = ''] = span.match(/^([\w.@+-]+(?:\/[\w.@+-]+)*\/?)(:\d+(?:-\d+)?)?$/) ?? [];
    if (!path || path.split('/').includes('..')) continue;
    if (path.includes('/') && existsSync(join(root, path))) { out[span] = join(root, path) + line; continue; }
    let found = files.filter((f) => f === path || f.endsWith(`/${path}`));
    if (found.includes(path)) found = [path];
    // Several packages can have the same file: prefer the ones the document mentions.
    if (found.length > 1) {
      const near = found.filter((f) => named.some((n) => f.startsWith(`${n}/`)));
      if (near.length) found = near;
    }
    if (found.length === 1) out[span] = join(root, found[0]) + line;
    else if (path.includes('/') && /\.[A-Za-z]\w*$/.test(path)) {
      // Not there yet, or ambiguous. Only complete it when it clearly starts at the repo root.
      const fromRoot = !found.length && files.some((f) => f.startsWith(`${path.split('/').slice(0, 2).join('/')}/`));
      out[span] = fromRoot ? join(root, path) + line : span;
    }
  }
  return out;
}
