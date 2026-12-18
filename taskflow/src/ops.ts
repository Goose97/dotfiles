import { randomUUID } from 'node:crypto';
import {
  appendFileSync, chmodSync, constants, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync,
  readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import type { DatabaseSync } from 'node:sqlite';
import { type Config, flowDir, ROOT, taskDir } from './config.ts';
import { type Level, reviewFor } from './matrix.ts';
import { git, logged, run, tryGit } from './sh.ts';
import { event, type Finding, move, type Plan, type PlanTask, type Task, task, tasks, tx, withLock } from './store.ts';

export const CLI = 'peanut taskflow';
const REFS = join(ROOT, 'skill/references');
export const ref = (t: Task) => `${t.flow}/${t.id}`;
export const flowBranch = (flow: string) => `feat/${flow}`;
const repoRoot = (c: Config, repo: string) => join(c.worktreeRoot, basename(c.repos[repo].path));
export const mainWorktree = (c: Config, repo: string, flow: string) => join(repoRoot(c, repo), `${flow}--main`);
const contractDir = (flow: string, v: number) => join(flowDir(flow), 'contract', `v${v}`);
const read = (p: string) => (existsSync(p) ? readFileSync(p, 'utf8') : '');
const list = (items: string[] | undefined) => (items ?? []).map((i) => `- ${i}`).join('\n');

// ---------- plan ----------

export function writeSpecs(plan: Plan): void {
  for (const t of plan.tasks) {
    const dir = taskDir(plan.flow, t.id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'spec.md'), specText(plan, t));
  }
  const n = readdirSync(flowDir(plan.flow)).filter((f) => /^plan-\d+\.json$/.test(f)).length + 1;
  writeFileSync(join(flowDir(plan.flow), `plan-${n}.json`), JSON.stringify(plan, null, 2));
}

function specText(plan: Plan, t: PlanTask): string {
  const { check } = reviewFor(t.category, t.complexity, !!t.sensitive);
  return `# ${t.id}: ${t.title}

${t.repo} · ${t.category} · ${t.complexity}${t.sensitive ? ' · sensitive' : ''}
Part of: ${plan.title}
Depends on: ${t.deps?.join(', ') || 'nothing'}

## Goal
${t.goal}

## Scope
${t.scope}

## Done when
${list(t.done_when)}

## Stop and report blocked if
${list([...(t.stop_if ?? []), ...(t.category === 'contract' ? [] : ['the API contract would have to change']), 'the work clearly exceeds this scope'])}

## Reviewers will look at
${list(check)}

## Test commands
${t.tests?.length ? t.tests.map((c) => `    ${c}`).join('\n') : 'None given. Say in the report how you checked the work.'}
${t.notes ? `\n## Notes\n${t.notes}\n` : ''}`;
}

// ---------- worktrees ----------

function ensureFlowBranch(c: Config, repo: string, flow: string): string {
  const r = c.repos[repo];
  const wt = mainWorktree(c, repo, flow);
  if (existsSync(wt)) return wt;
  mkdirSync(dirname(wt), { recursive: true });
  const branch = flowBranch(flow);
  if (tryGit(r.path, 'rev-parse', '--verify', `refs/heads/${branch}`)) git(r.path, 'worktree', 'add', wt, branch);
  else {
    if (r.base.startsWith('origin/')) git(r.path, 'fetch', '--quiet', 'origin', r.base.slice('origin/'.length));
    git(r.path, 'worktree', 'add', '--no-track', '-b', branch, wt, r.base);
  }
  return wt;
}

/** Brings over what git doesn't: env files as links, build output as copy-on-write clones. */
export async function prepare(c: Config, repo: string, wt: string, log: string): Promise<void> {
  const r = c.repos[repo];
  const target = (p: string) => { mkdirSync(dirname(join(wt, p)), { recursive: true }); return join(wt, p); };
  for (const p of r.link ?? []) if (existsSync(join(r.path, p)) && !existsSync(join(wt, p))) symlinkSync(join(r.path, p), target(p));
  for (const p of r.seed ?? []) {
    if (!existsSync(join(r.path, p)) || existsSync(join(wt, p))) continue;
    cpSync(join(r.path, p), target(p), { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE });
  }
  if (r.seedIgnored) {
    const skip = r.seedIgnored.exclude.map((s) => new RegExp(s));
    for (const p of run('git', ['ls-files', '-oi', '--exclude-standard', '-z'], r.path).split('\0')) {
      if (!p || skip.some((s) => s.test(p)) || existsSync(join(wt, p))) continue;
      try { copyFileSync(join(r.path, p), target(p), constants.COPYFILE_FICLONE); } catch (e) { appendFileSync(log, `not seeded: ${p}: ${(e as Error).message}\n`); }
    }
  }
  for (const s of r.setup ?? []) if (await logged(s, wt, log)) throw new Error(`setup failed: ${s} (see ${log})`);
}

/**
 * Regenerates the client SDK from a contract snapshot. The client's own generator only downloads from a
 * server, so it runs unmodified with a `curl` in front of it that serves the snapshot's files.
 */
export async function applyContract(c: Config, repo: string, wt: string, files: string, log: string): Promise<void> {
  const command = c.repos[repo].applyContract;
  if (!command) return;
  const shim = mkdtempSync(join(tmpdir(), 'taskflow-curl-'));
  try {
    writeFileSync(join(shim, 'curl'), `#!/bin/bash
out=""; url=""
while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift 2;; http*) url="$1"; shift;; *) shift;; esac; done
src="$TASKFLOW_CONTRACT/\${url##*/}"
case "$url" in */api/v2/openapi/*) ;; *) echo "taskflow: unexpected download $url" >&2; exit 1;; esac
[ -f "$src" ] && [ -n "$out" ] || { echo "taskflow: no contract file for $url" >&2; exit 1; }
cp "$src" "$out"
`);
    chmodSync(join(shim, 'curl'), 0o755);
    const env = { PATH: `${shim}:${process.env.PATH}`, TASKFLOW_CONTRACT: files };
    if (await logged(command, wt, log, env)) throw new Error(`SDK generation failed (see ${log})`);
  } finally { rmSync(shim, { recursive: true, force: true }); }
}

export async function snapshotContract(c: Config, repo: string, wt: string, out: string, log: string): Promise<void> {
  const contract = c.repos[repo].contract;
  if (!contract) throw new Error(`repo "${repo}" has no contract configured`);
  if (await logged(contract.command, wt, log)) throw new Error(`contract generation failed (see ${log})`);
  mkdirSync(out, { recursive: true });
  for (const [name, from] of Object.entries(contract.files)) copyFileSync(join(wt, from), join(out, name));
}

const flowVersion = (db: DatabaseSync, flow: string) =>
  (db.prepare('SELECT contract_version v FROM flows WHERE id = ?').get(flow) as { v: number }).v;

export async function updateContract(db: DatabaseSync, c: Config, t: Task): Promise<void> {
  const v = flowVersion(db, t.flow);
  if (!t.worktree) throw new Error(`${ref(t)} has no worktree`);
  if (v > 0) await applyContract(c, t.repo, t.worktree, contractDir(t.flow, v), join(taskDir(t.flow, t.id), 'setup.log'));
  db.prepare('UPDATE tasks SET contract_version = ? WHERE flow = ? AND id = ?').run(v, t.flow, t.id);
  event(db, t.flow, t.id, 'contract_applied', `v${v}`);
}

// ---------- implementer ----------

export async function start(db: DatabaseSync, c: Config, t: Task): Promise<void> {
  const retry = t.status === 'blocked' && !t.session_id;
  if (!t.ready && !retry) throw new Error(`${ref(t)} isn't ready (${t.status}; needs ${t.deps.join(', ') || 'plan approval'})`);
  const r = c.repos[t.repo];
  const main = ensureFlowBranch(c, t.repo, t.flow);
  const branch = `taskflow/${t.flow}/${t.id}`;
  const wt = join(repoRoot(c, t.repo), `${t.flow}--${t.id}`);
  const base = t.base_sha ?? git(main, 'rev-parse', 'HEAD');
  move(db, t, 'running', 'preparing worktree', { branch, worktree: wt, base_sha: base });
  try {
    if (!existsSync(wt)) git(r.path, 'worktree', 'add', '--no-track', '-b', branch, wt, base);
    await prepare(c, t.repo, wt, join(taskDir(t.flow, t.id), 'setup.log'));
    await updateContract(db, c, task(db, ref(t)));
    launch(db, c, task(db, ref(t)));
  } catch (e) {
    move(db, task(db, ref(t)), 'blocked', `setup: ${(e as Error).message}`);
    throw e;
  }
}

function openTab(label: string, cwd: string, argv: string[]): string {
  const session = process.env.REX_SESSION ?? process.env.REX_BLOCK;
  if (!session) throw new Error('not inside Rex: set REX_SESSION');
  const out = JSON.parse(run('rex', ['window', 'new', '-s', session, label, '-c', cwd, '--focus=false', '--json', '--', ...argv]));
  const id = JSON.stringify(out).match(/"(block:[0-9a-f-]+)"/)?.[1];
  if (!id) throw new Error('Rex did not return a pane ID');
  return id;
}
export const tabAlive = (id: string | null) => !!id && spawnSync('rex', ['block', 'inspect', id, '--json']).status === 0;

/** Opens the implementer's tab, or reopens it with its conversation intact. */
export function launch(db: DatabaseSync, c: Config, t: Task, message?: string): void {
  const dir = taskDir(t.flow, t.id);
  const session = t.session_id ?? randomUUID();
  const prompt = message ?? `Implement one task. Read ${join(REFS, 'implementer.md')} and then ${join(dir, 'spec.md')}, and start. The task is ${ref(t)} and its command is \`${CLI}\`.`;
  const block = openTab(`${t.id} ${t.title}`.slice(0, 40), t.worktree!, [
    'claude', '--add-dir', dir, REFS, '--model', c.implementerModel, '--name', `tf-${t.flow}-${t.id}`,
    ...(t.session_id ? ['--resume', session] : ['--session-id', session]), '--', prompt,
  ]);
  db.prepare('UPDATE tasks SET session_id = ?, block_id = ? WHERE flow = ? AND id = ?').run(session, block, t.flow, t.id);
  event(db, t.flow, t.id, 'tab_opened', block);
}

function tell(db: DatabaseSync, c: Config, t: Task, message: string): void {
  if (!tabAlive(t.block_id)) return launch(db, c, t, message);
  run('rex', ['send', '-b', t.block_id!, message]);
  run('rex', ['send-key', '-b', t.block_id!, 'enter']);
}

function assertCommitted(t: Task): string {
  const dirty = git(t.worktree!, 'status', '--porcelain');
  if (dirty) throw new Error(`uncommitted changes in ${t.worktree}:\n${dirty}`);
  const head = git(t.worktree!, 'rev-parse', 'HEAD');
  if (head === t.base_sha) throw new Error(`no commits on ${t.branch} yet`);
  return head;
}

export function report(db: DatabaseSync, t: Task, text: string): void {
  const head = assertCommitted(t);
  writeFileSync(join(taskDir(t.flow, t.id), 'report.md'), text);
  move(db, t, 'reported', head.slice(0, 10), { head_sha: head });
}

export function changes(db: DatabaseSync, c: Config, t: Task, text: string): void {
  const dir = taskDir(t.flow, t.id);
  const n = readdirSync(dir).filter((f) => f.startsWith('feedback-')).length + 1;
  const file = join(dir, `feedback-${n}.md`);
  writeFileSync(file, text);
  if (t.status === 'triage') event(db, t.flow, t.id, 'fixing_findings');
  else if (['inbox', 'approved'].includes(t.status)) event(db, t.flow, t.id, 'human_changes');
  move(db, t, 'running', `feedback ${n}`);
  tell(db, c, t, `Read ${file}, address it, commit, and report again with ${CLI} report ${ref(t)}.`);
}

// ---------- checks ----------

async function checks(db: DatabaseSync, c: Config, t: Task, log: string): Promise<string | null> {
  const r = c.repos[t.repo];
  const env = { TASKFLOW_BASE: t.base_sha! };
  for (const g of r.gate ?? []) if (await logged(g, t.worktree!, log, env)) return g;
  const runTests = async () => {
    for (const g of JSON.parse(t.tests) as string[]) if (await logged(g, t.worktree!, log, env)) return g;
    return null;
  };
  const failed = await (r.testLock && t.tests !== '[]' ? withLock(db, r.testLock, runTests) : runTests());
  if (failed) return failed;
  if (git(t.worktree!, 'status', '--porcelain')) return 'worktree clean after checks';
  return git(t.worktree!, 'rev-parse', 'HEAD') === t.head_sha ? null : 'commit unchanged during checks';
}

export async function gate(db: DatabaseSync, c: Config, t: Task): Promise<boolean> {
  if (t.status !== 'reported') throw new Error(`${ref(t)} is ${t.status}, not reported`);
  if (assertCommitted(t) !== t.head_sha) throw new Error('the branch moved after the report; ask the implementer to report again');
  const log = join(taskDir(t.flow, t.id), 'gate.log');
  writeFileSync(log, `commit ${t.head_sha}\n`);
  const failed = await checks(db, c, t, log);
  move(db, t, failed ? 'gate_failed' : 'gate_passed', failed ?? '');
  return !failed;
}

// ---------- human review ----------

/** Fixes for review findings may skip a second human review, unless the human asked for changes since. */
function maySkipHuman(db: DatabaseSync, c: Config, t: Task): boolean {
  const last = db.prepare(`SELECT type FROM events WHERE flow = ? AND task = ? AND type IN ('fixing_findings', 'human_changes', 'takeover')
    ORDER BY id DESC LIMIT 1`).get(t.flow, t.id) as { type: string } | undefined;
  return !!t.accepted_sha && last?.type === 'fixing_findings' && t.round < c.maxReviewRounds;
}

export function submit(db: DatabaseSync, c: Config, t: Task, level: Level, summary: string, unchanged?: string): string {
  if (t.status !== 'gate_passed') throw new Error(`${ref(t)} is ${t.status}, not gate_passed`);
  const { modes, check } = reviewFor(t.category, level, !!t.sensitive);
  if (unchanged) {
    if (!maySkipHuman(db, c, t)) throw new Error('this needs human review: submit it without --behavior-unchanged');
    move(db, t, 'ai_review', `behavior unchanged: ${unchanged}`, { actual_complexity: level });
    return `${ref(t)}: straight to AI review`;
  }
  const stat = git(t.worktree!, 'diff', '--stat', `${t.base_sha}..${t.head_sha}`);
  const delta = t.accepted_sha && t.accepted_sha !== t.head_sha ? t.accepted_sha : null;
  const text = `# ${ref(t)}: ${t.title}

${t.repo} · ${t.category} · ${level}${level === t.complexity ? '' : ` (planned: ${t.complexity})`}${t.sensitive ? ' · sensitive' : ''}

${summary.trim()}

**Review:** ${modes.join(' + ')}
**Check:** ${check.join('; ')}
**Checks run:** passed at \`${t.head_sha!.slice(0, 10)}\`${t.tests === '[]' ? ' (formatting only: no tests in the spec)' : ''}
${delta ? `**Changed since you accepted it:** \`git -C ${t.worktree} diff ${delta.slice(0, 10)}..HEAD\`\n` : ''}
\`\`\`
${stat}
\`\`\`
Diff: \`git -C ${t.worktree} diff ${t.base_sha!.slice(0, 10)}..HEAD\`
`;
  writeFileSync(join(taskDir(t.flow, t.id), 'packet.md'), text);
  move(db, t, 'inbox', modes.join(' + '), { actual_complexity: level });
  return text;
}

export function reviewTab(c: Config, t: Task): void {
  if (!t.worktree || !t.base_sha) throw new Error(`${ref(t)} hasn't started`);
  openTab(`review ${t.id}`, t.worktree, ['claude', '--add-dir', dirname(c.reviewMapSkill), taskDir(t.flow, t.id), '--name', `review-${t.flow}-${t.id}`, '--',
    `Read ${c.reviewMapSkill} and follow it in local mode with --base ${t.base_sha}. The intent is stated in ${join(taskDir(t.flow, t.id), 'spec.md')}. Don't change any files in this repository.`]);
}

const decide = (t: Task, text: string) => appendFileSync(join(taskDir(t.flow, t.id), 'decisions.md'), `- ${text}\n`);

export function accept(db: DatabaseSync, t: Task, quote: string): void {
  if (t.status !== 'inbox') throw new Error(`${ref(t)} is ${t.status}, not in the inbox`);
  if (assertCommitted(t) !== t.head_sha) throw new Error('the branch moved since it was submitted; it needs a new report');
  move(db, t, 'ai_review', `accepted: "${quote}"`, { accepted_sha: t.head_sha });
  decide(t, `Accepted ${t.head_sha!.slice(0, 10)}: ${quote}`);
}

export function takeover(db: DatabaseSync, t: Task): void {
  event(db, t.flow, t.id, 'takeover');
  move(db, t, 'running', 'human takeover');
}

// ---------- AI review ----------

export function parseReview(text: string): Finding[] {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end < start) throw new Error('the reviewer returned no JSON');
  const out = JSON.parse(text.slice(start, end + 1));
  if (!Array.isArray(out.findings)) throw new Error('the review has no findings array');
  for (const f of out.findings) {
    if (!['high', 'medium', 'low'].includes(f.severity) || !f.file || !f.summary || !f.scenario) throw new Error(`malformed finding: ${JSON.stringify(f)}`);
  }
  if (out.verdict !== 'pass' && out.verdict !== 'changes') throw new Error('the review has no verdict');
  if (out.verdict === 'changes' && !out.findings.length) throw new Error('the reviewer asked for changes without findings');
  return out.findings;
}

/** The reviewer sees a clean export of the commit: no .env, no build output, and not the implementer's report. */
export async function aiReview(db: DatabaseSync, c: Config, t: Task): Promise<Finding[]> {
  if (t.status !== 'ai_review') throw new Error(`${ref(t)} is ${t.status}, not ai_review`);
  if (assertCommitted(t) !== t.head_sha) throw new Error('the branch moved since it was checked');
  const dir = taskDir(t.flow, t.id);
  const round = t.round + 1;
  const tree = mkdtempSync(join(tmpdir(), 'taskflow-review-'));
  try {
    const tar = join(tree, '.tree.tar');
    git(t.worktree!, 'archive', '-o', tar, t.head_sha!);
    run('tar', ['-xf', tar, '-C', tree]);
    rmSync(tar);
    const input = join(tree, '.taskflow-review');
    mkdirSync(input);
    copyFileSync(join(dir, 'spec.md'), join(input, 'spec.md'));
    writeFileSync(join(input, 'decisions.md'), read(join(dir, 'decisions.md')) || 'None.\n');
    writeFileSync(join(input, 'change.diff'), run('git', ['diff', '--no-color', '--no-ext-diff', `${t.base_sha}..${t.head_sha}`], t.worktree!));
    const r = spawnSync('pi', ['-p', '--no-session', '--no-skills', '--no-mcp', '--no-approve', '--model', c.reviewer.model, '--tools', 'read,grep,find,ls',
      '@.taskflow-review/spec.md', '@.taskflow-review/decisions.md', '@.taskflow-review/change.diff', read(join(REFS, 'reviewer.md'))],
      { cwd: tree, encoding: 'utf8', timeout: c.reviewer.timeoutMinutes * 60_000, maxBuffer: 64 * 1024 * 1024 });
    writeFileSync(join(dir, `review-${round}.txt`), `${r.stdout ?? ''}\n${r.stderr ?? ''}`);
    if (r.error || r.status !== 0) throw new Error(`the reviewer failed: ${r.error?.message ?? r.stderr.trim().slice(-500)}`);
    const findings = parseReview(r.stdout);
    tx(db, () => findings.forEach((f, i) => db.prepare('INSERT OR REPLACE INTO findings (flow, task, round, n, severity, file, line, summary, scenario) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(t.flow, t.id, round, i + 1, f.severity, f.file, f.line ?? null, f.summary, f.scenario)));
    move(db, t, 'triage', `round ${round}: ${findings.length} findings`, { round, reviewed_sha: t.head_sha });
    if (!findings.length) approve(db, task(db, ref(t)));
    return findings;
  } finally { rmSync(tree, { recursive: true, force: true }); }
}

type Row = Finding & { n: number; status: string; reason: string | null };
export const findingsOf = (db: DatabaseSync, t: Task, round = t.round) =>
  db.prepare('SELECT * FROM findings WHERE flow = ? AND task = ? AND round = ? ORDER BY n').all(t.flow, t.id, round) as unknown as Row[];

export function triage(db: DatabaseSync, t: Task, n: number, status: string, reason: string): void {
  if (t.status !== 'triage') throw new Error(`${ref(t)} is ${t.status}, not in triage`);
  if (!['confirmed', 'rejected', 'escalated'].includes(status)) throw new Error('use confirmed, rejected or escalated');
  if (!reason) throw new Error('a reason is required');
  const r = db.prepare('UPDATE findings SET status = ?, reason = ? WHERE flow = ? AND task = ? AND round = ? AND n = ?').run(status, reason, t.flow, t.id, t.round, n);
  if (!r.changes) throw new Error(`no finding ${n} in round ${t.round}`);
  event(db, t.flow, t.id, `finding_${status}`, `#${n}: ${reason}`);
  if (status === 'rejected') decide(t, `Finding "${findingsOf(db, t)[n - 1].summary}" was rejected: ${reason}`);
}

export function approve(db: DatabaseSync, t: Task): void {
  const left = findingsOf(db, t).filter((f) => f.status !== 'rejected');
  if (left.length) throw new Error(`findings still need action: ${left.map((f) => `#${f.n} ${f.status}`).join(', ')}`);
  move(db, t, 'approved', t.reviewed_sha!.slice(0, 10));
}

// ---------- integration ----------

export async function integrate(db: DatabaseSync, c: Config, t: Task, message: string): Promise<string> {
  if (t.status !== 'approved') throw new Error(`${ref(t)} is ${t.status}, not approved`);
  if (t.stale) throw new Error('the contract changed since this task started; run "contract apply", then have it re-reviewed');
  const main = mainWorktree(c, t.repo, t.flow);
  return withLock(db, `integrate-${t.repo}-${t.flow}`, async () => {
    if (assertCommitted(t) !== t.reviewed_sha) throw new Error('the branch is not at the reviewed commit');
    if (git(main, 'status', '--porcelain')) throw new Error(`uncommitted changes in ${main}`);
    if (git(main, 'branch', '--show-current') !== flowBranch(t.flow)) throw new Error(`${main} is not on ${flowBranch(t.flow)}`);
    const onto = git(main, 'rev-parse', 'HEAD');
    const log = join(taskDir(t.flow, t.id), 'integrate.log');
    if (onto !== t.base_sha) {
      try { git(t.worktree!, 'rebase', '--onto', onto, t.base_sha!); } catch (e) {
        tryGit(t.worktree!, 'rebase', '--abort');
        throw new Error(`rebase onto ${flowBranch(t.flow)} conflicts; send it back with "changes"\n${(e as Error).message}`);
      }
      const head = git(t.worktree!, 'rev-parse', 'HEAD');
      const rebased = { ...t, base_sha: onto, head_sha: head };
      const failed = await checks(db, c, rebased, log);
      if (failed) {
        db.prepare('UPDATE tasks SET base_sha = ?, head_sha = ?, accepted_sha = NULL WHERE flow = ? AND id = ?').run(onto, head, t.flow, t.id);
        move(db, t, 'running', `checks failed after rebase: ${failed}`);
        throw new Error(`checks failed after the rebase: ${failed} (see ${log}). The task is running again; tell the implementer with "message".`);
      }
      db.prepare('UPDATE tasks SET base_sha = ?, head_sha = ?, reviewed_sha = ? WHERE flow = ? AND id = ?').run(onto, head, head, t.flow, t.id);
    }
    const v = flowVersion(db, t.flow) + 1;
    if (t.category === 'contract') await snapshotContract(c, t.repo, t.worktree!, contractDir(t.flow, v), log);
    git(main, 'merge', '--squash', t.branch!);
    try { run('git', ['commit', '-F', '-'], main, message); } catch (e) {
      git(main, 'reset', '--hard', onto);
      throw e;
    }
    const sha = git(main, 'rev-parse', 'HEAD');
    if (t.category === 'contract') db.prepare('UPDATE flows SET contract_version = ? WHERE id = ?').run(v, t.flow);
    move(db, t, 'integrated', sha.slice(0, 10), { merged_sha: sha });
    return sha;
  });
}

export function message(db: DatabaseSync, c: Config, t: Task, text: string): void {
  if (!['running', 'blocked'].includes(t.status)) throw new Error(`${ref(t)} is ${t.status}; use "changes" to send it back`);
  if (t.status === 'blocked') move(db, t, 'running', 'unblocked');
  tell(db, c, t, text.replace(/\s*\n\s*/g, ' '));
}

export function cleanup(db: DatabaseSync, c: Config, t: Task): void {
  if (!['integrated', 'cancelled'].includes(t.status)) throw new Error(`${ref(t)} is ${t.status}`);
  if (t.worktree && existsSync(t.worktree)) git(c.repos[t.repo].path, 'worktree', 'remove', t.worktree);
  if (tabAlive(t.block_id)) run('rex', ['block', 'close', t.block_id!]);
  event(db, t.flow, t.id, 'cleaned_up', `branch ${t.branch} kept`);
}

/** Blocks until an implementer needs the coordinator, so it can run as a background command. */
export async function wait(db: DatabaseSync, flow: string, since: number, minutes: number): Promise<string> {
  const until = Date.now() + minutes * 60_000;
  for (;;) {
    const all = tasks(db, flow);
    const last = (db.prepare('SELECT coalesce(max(id), 0) id FROM events').get() as { id: number }).id;
    const news = all.filter((t) => ['reported', 'blocked'].includes(t.status)).flatMap((t) => {
      const e = db.prepare('SELECT id, type, detail FROM events WHERE flow = ? AND task = ? AND type = ? ORDER BY id DESC LIMIT 1').get(flow, t.id, t.status) as { id: number; type: string; detail: string };
      return e.id > since ? [`${ref(t)} ${e.type}: ${e.detail}`] : [];
    });
    for (const t of all) if (t.status === 'running' && t.block_id && !tabAlive(t.block_id)) news.push(`${ref(t)} tab closed without a report`);
    if (news.length) return `${news.join('\n')}\nnext: --since ${last}`;
    if (Date.now() > until) return `nothing yet; running: ${all.filter((t) => t.status === 'running').map(ref).join(', ') || 'none'}\nnext: --since ${last}`;
    await new Promise((r) => setTimeout(r, 3000));
  }
}
