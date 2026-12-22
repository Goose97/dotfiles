import { randomUUID } from 'node:crypto';
import {
  appendFileSync, chmodSync, constants, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync,
  readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import type { DatabaseSync } from 'node:sqlite';
import { type Config, flowDir, type Harness, type Preset, ROOT, taskDir } from './config.ts';
import { type Level, LEVELS, reviewFor } from './matrix.ts';
import { muteTab } from './quiet.ts';
import { paneOf } from './rex.ts';
import { modelNamed, nameOf, route } from './routing.ts';
import { git, logged, run, tryGit } from './sh.ts';
import { event, type Finding, type Item, move, type Plan, type PlanTask, type Task, task, tasks, tx, withLock } from './store.ts';
import { bare, claudeResult, collect, parseLog, record, type Usage } from './usage.ts';

export const CLI = 'peanut taskflow';
const REFS = join(ROOT, 'skill/references');
export const ref = (t: Task) => `${t.flow}/${t.id}`;
export const flowBranch = (flow: string) => `feat/${flow}`;
const repoRoot = (c: Config, repo: string) => join(c.worktreeRoot, basename(c.repos[repo].path));
const contractDir = (flow: string, v: number) => join(flowDir(flow), 'contract', `v${v}`);
const read = (p: string) => (existsSync(p) ? readFileSync(p, 'utf8') : '');
const list = (items: Item[] | undefined) =>
  (items ?? []).map((i) => (typeof i === 'string' ? `- ${i}` : [`- ${i.text}`, ...i.items.map((s) => `  - ${s}`)].join('\n'))).join('\n');

// ---------- plan ----------

/** The flow's preset. Flows from before presets use the default one. */
export function presetOf(db: DatabaseSync, c: Config, flow: string): Preset & { name: string } {
  const row = db.prepare('SELECT preset FROM flows WHERE id = ?').get(flow) as { preset: string | null } | undefined;
  if (!row) throw new Error(`no flow "${flow}"`);
  const name = row.preset ?? c.defaultPreset;
  if (!c.presets[name]) throw new Error(`${flow} uses the preset "${name}", which config.json no longer has; pick another with plan import --preset`);
  return { name, ...c.presets[name] };
}

/**
 * Gives each of the flow's tasks that hasn't started its implementer: the one the plan names, or a routed one. It is
 * settled here, before the human approves the plan, so they see it. `again` forgets what was settled, for a new preset.
 */
export function assignModels(db: DatabaseSync, c: Config, plan: Plan, again: boolean): void {
  const { implementer } = presetOf(db, c, plan.flow);
  const set = (t: Task, m: Model | null, routed = 0) => db.prepare('UPDATE tasks SET harness = ?, model = ?, routed = ? WHERE flow = ? AND id = ?').run(m?.harness ?? null, m?.model ?? null, routed, t.flow, t.id);
  const waiting = tasks(db, plan.flow).filter((t) => ['draft', 'planned'].includes(t.status) && t.category !== 'integration');
  if (again) for (const t of waiting) set(t, null);
  const open = (t: Task) => plan.tasks.find((p) => p.id === t.id);
  for (const t of waiting) {
    const named = open(t)?.implementer;
    // An imported task may have changed category or complexity, so it is routed again.
    if (named) set(t, modelNamed(c, named));
    else if (implementer !== 'route') { if (open(t)) set(t, null); }
    else if (open(t) || again) { set(t, null); set(t, route(db, c, t), 1); }
  }
}

/**
 * Changes a task's implementer. One that has started goes on in a new session of the new model, which reads the spec
 * and the commits so far when the task is next sent back or unblocked.
 */
export function assign(db: DatabaseSync, c: Config, t: Task, name: string): string {
  const m = modelNamed(c, name);
  if (t.category === 'integration') throw new Error(`${ref(t)} is for the human`);
  if (t.harness === m.harness && t.model === m.model) throw new Error(`${ref(t)} already has ${name}`);
  const started = !['draft', 'planned'].includes(t.status);
  if (started && !['reported', 'gate_failed', 'gate_passed', 'inbox', 'triage', 'approved', 'blocked'].includes(t.status)) throw new Error(`${ref(t)} is ${t.status}; assign another model once it is reported or blocked`);
  if (started) {
    tidy(t, () => collect(db, c, t.flow, t.id), 'usage not recorded');
    closeTabs(db, t);
  }
  tx(db, () => {
    db.prepare('UPDATE tasks SET harness = ?, model = ?, routed = 0, session_id = NULL WHERE flow = ? AND id = ?').run(m.harness, m.model, t.flow, t.id);
    event(db, t.flow, t.id, 'assigned', `${t.model ?? 'preset'} -> ${m.model}`);
  });
  return `${ref(t)}: ${name} (${m.harness} ${m.model})${started ? '; it takes over at the next "changes" or "message"' : ''}`;
}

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
**Part of:** ${plan.title}
**Depends on:** ${t.deps?.join(', ') || 'nothing'}

## Goal
${t.goal}

## In scope
${list(t.scope.in)}

## Out of scope
${list(t.scope.out) || 'Nothing called out.'}
${(t.sections ?? []).map((s) => `
## ${s.title}
${[s.text, s.code && `\`\`\`${s.lang ?? ''}\n${s.code.join('\n')}\n\`\`\``, s.items && list(s.items)].filter(Boolean).join('\n\n')}
`).join('')}
## Done when
${list(t.done_when)}

## Stop and report blocked if
${list([...(t.stop_if ?? []), ...(t.category === 'contract' ? [] : ['the API contract would have to change']), 'the work clearly exceeds this scope'])}

## Reviewers will look at
${list(check)}

## Test commands
${t.tests?.length ? t.tests.map((c) => `    ${c}`).join('\n') : 'None given. Say in the report how you checked the work.'}
${t.notes?.length ? `\n## Notes\n${list(t.notes)}\n` : ''}`;
}

// ---------- worktrees ----------

const flowTip = (c: Config, repo: string, flow: string) => tryGit(c.repos[repo].path, 'rev-parse', '--verify', '--quiet', `refs/heads/${flowBranch(flow)}`);

/**
 * The feature branch is only a branch: it has no worktree of its own, so the human can check it out in the repo
 * itself, with its build cache and services, or leave it alone. Returns its tip.
 */
function ensureFlowBranch(c: Config, repo: string, flow: string): string {
  const r = c.repos[repo];
  const tip = flowTip(c, repo, flow);
  if (tip) return tip;
  if (r.base.startsWith('origin/')) git(r.path, 'fetch', '--quiet', 'origin', r.base.slice('origin/'.length));
  git(r.path, 'branch', '--no-track', flowBranch(flow), r.base);
  return flowTip(c, repo, flow)!;
}

/** The worktree that has `branch` checked out, if any: the repo itself or one made by hand. */
function checkedOutAt(repo: string, branch: string): string | undefined {
  return git(repo, 'worktree', 'list', '--porcelain').split('\n\n')
    .find((w) => w.split('\n').includes(`branch refs/heads/${branch}`))?.match(/^worktree (.+)$/m)?.[1];
}

/**
 * Moves the feature branch from `onto` to `sha`, its child. Where the branch is checked out it is fast-forwarded
 * there, so the files follow and unrelated uncommitted changes stay; otherwise only the ref moves.
 */
function advance(repo: string, branch: string, sha: string, onto: string): void {
  const at = checkedOutAt(repo, branch);
  if (!at) return void git(repo, 'update-ref', `refs/heads/${branch}`, sha, onto);
  try { git(at, 'merge', '--ff-only', '--quiet', sha); } catch (e) {
    throw new Error(`${at} has ${branch} checked out and can't take the commit: commit or stash the changes it would overwrite, then integrate again\n${(e as Error).message}`);
  }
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
  if (t.category === 'integration') throw new Error(`${ref(t)} is for the human to check on ${flowBranch(t.flow)}; they record the result with "verify"`);
  const r = c.repos[t.repo];
  const tip = ensureFlowBranch(c, t.repo, t.flow);
  const branch = `taskflow/${t.flow}/${t.id}`;
  const wt = join(repoRoot(c, t.repo), `${t.flow}--${t.id}`);
  const base = t.base_sha ?? tip;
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
  const session = process.env.REX_BLOCK ?? process.env.REX_SESSION; // the pane first: its tab may have moved to the flow's session
  if (!session) throw new Error('not inside Rex: set REX_SESSION');
  const out = JSON.parse(run('rex', ['window', 'new', '-s', session, label, '-c', cwd, '--focus=false', '--json', '--', ...argv]));
  const id = JSON.stringify(out).match(/"(block:[0-9a-f-]+)"/)?.[1];
  if (!id) throw new Error('Rex did not return a pane ID');
  return id;
}
export const tabAlive = (id: string | null) => paneOf(id) !== null;

// Agents get their files through these commands. Giving them the folder with --add-dir would make Claude Code
// ask the user to trust a new directory for every task.
export const spec = (t: Task) => read(join(taskDir(t.flow, t.id), 'spec.md'));
export const brief = (t: Task) => `${read(join(REFS, 'implementer.md'))}\nYour task is ${ref(t)}; use that as REF.\n\n---\n\n${spec(t)}`;
export function feedback(t: Task): string {
  const dir = taskDir(t.flow, t.id);
  const n = readdirSync(dir).filter((f) => /^feedback-\d+\.md$/.test(f)).length;
  if (!n) throw new Error(`no feedback for ${ref(t)}`);
  return read(join(dir, `feedback-${n}.md`));
}

const tabName = (t: Task) => `${t.id} ${t.title}`.slice(0, 40);

/** The command line that starts or resumes an implementer. */
function implementerArgv(t: Task, harness: Harness, model: string, session: string, prompt: string | null): string[] {
  const name = `tf-${t.flow}-${t.id}`;
  const message = prompt === null ? [] : ['--', prompt];
  if (harness === 'claude') return ['claude', '--model', model, '--name', name, ...(t.session_id ? ['--resume', session] : ['--session-id', session]), ...message];
  // --session-id both creates and resumes. --no-approve skips the trust prompt a new worktree would get for project
  // files; pi doesn't look in .claude/skills, so the repo's skills are passed by hand.
  const skills = ['.claude/skills', '.agents/skills'].filter((d) => existsSync(join(t.worktree!, d))).flatMap((d) => ['--skill', d]);
  return ['pi', '--model', model, '--name', name, '--session-id', session, '--no-approve', ...skills, ...message];
}

/**
 * Opens the implementer's tab, or reopens it with its conversation intact. With a null message it just waits there.
 * A task keeps the harness and model it started with, even if the flow's preset changes later.
 */
export function launch(db: DatabaseSync, c: Config, t: Task, message?: string | null): void {
  const { implementer } = presetOf(db, c, t.flow);
  // Planned before its flow had routing: pick now.
  const preset = implementer === 'route' ? (t.model ? null : route(db, c, t)) : implementer;
  const harness = (t.harness ?? preset?.harness) as Harness;
  const model = t.model ?? (harness === preset?.harness ? preset.model : null);
  if (!model) throw new Error(`${ref(t)} runs in ${harness}, but has no model recorded`);
  const session = t.session_id ?? randomUUID();
  // Another model had this task before: the new session knows nothing of it.
  const takesOver = !t.session_id && !!db.prepare('SELECT 1 FROM sessions WHERE flow = ? AND task = ?').get(t.flow, t.id);
  const prompt = takesOver ? `You take over task ${ref(t)} from another agent. Run \`${CLI} brief ${ref(t)}\` for your instructions and the spec, and read the work so far: \`git status\` and \`git log -p ${t.base_sha!.slice(0, 10)}..HEAD\`.${message ? ` Then: ${message}` : ' Then wait for instructions.'}`
    : message !== undefined ? message : `Implement task ${ref(t)}. Run \`${CLI} brief ${ref(t)}\` for your instructions and the spec, then start.`;
  const block = openTab(tabName(t), t.worktree!, implementerArgv(t, harness, model, session, prompt));
  const window = paneOf(block)?.window ?? null;
  db.prepare('UPDATE tasks SET session_id = ?, block_id = ?, window_id = ?, harness = ?, model = ? WHERE flow = ? AND id = ?').run(session, block, window, harness, model, t.flow, t.id);
  db.prepare('INSERT OR IGNORE INTO sessions VALUES (?, ?, ?, ?, ?)').run(t.flow, t.id, session, harness, model);
  event(db, t.flow, t.id, 'tab_opened', block);
  // An implementer's turn ends are for the coordinator. A tab opened with no message is one the human asked for.
  if (prompt !== null) muteTab(c, window, true);
}

function tell(db: DatabaseSync, c: Config, t: Task, message: string): void {
  if (!tabAlive(t.block_id)) return launch(db, c, t, message);
  run('rex', ['send', '-s', t.block_id!, '-b', t.block_id!, message]);
  run('rex', ['send-key', '-s', t.block_id!, '-b', t.block_id!, 'enter']);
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

export function changes(db: DatabaseSync, c: Config, t: Task, text: string): string | null {
  const dir = taskDir(t.flow, t.id);
  const n = readdirSync(dir).filter((f) => f.startsWith('feedback-')).length + 1;
  const file = join(dir, `feedback-${n}.md`);
  writeFileSync(file, text);
  if (t.status === 'triage') event(db, t.flow, t.id, 'fixing_findings');
  else if (['inbox', 'approved'].includes(t.status)) event(db, t.flow, t.id, 'human_changes');
  move(db, t, 'running', `feedback ${n}`);
  tidy(t, () => closeReview(db, t));
  if (tabAlive(t.block_id)) muteTab(c, t.window_id, true); // the human may have been reviewing there
  tell(db, c, t, `Run \`${CLI} feedback ${ref(t)}\`, address it, commit, and report again with \`${CLI} report ${ref(t)} --file -\`.`);
  const up = c.routing?.escalate;
  if (!up || n <= up.after || nameOf(c, t.harness, t.model) === up.to) return null;
  return `${ref(t)} has come back ${n} times with ${bare(t.model ?? 'its model')}. If this round fails too, ask the user about "assign ${ref(t)} ${up.to}".`;
}

// ---------- checks ----------

/** The worktree's mise environment, so that a check finds the repo's tools with or without `mise exec`. */
function miseEnv(wt: string): Record<string, string> {
  const r = spawnSync('mise', ['env', '--json'], { cwd: wt, encoding: 'utf8' });
  return r.status === 0 ? JSON.parse(r.stdout) : {};
}

async function checks(db: DatabaseSync, c: Config, t: Task, log: string): Promise<string | null> {
  const r = c.repos[t.repo];
  const env = { ...miseEnv(t.worktree!), TASKFLOW_BASE: t.base_sha! };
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
  let where = '';
  tidy(t, () => {
    closeReview(db, t); // after a takeover, nvim still shows the previous commit
    where = openReview(db, c, task(db, ref(t)));
  }, `submitted, but the review didn't open (retry with "${CLI} review ${ref(t)}")`);
  return `${text}\n${where}`;
}

/** What the human has yet to see: everything since they last accepted the task, or else the whole task. */
function unreviewedFrom(t: Task): string {
  const seen = t.accepted_sha;
  return seen && t.head_sha && seen !== t.head_sha && tryGit(t.worktree!, 'merge-base', '--is-ancestor', seen, t.head_sha) !== undefined ? seen : t.base_sha!;
}

/** A pane to open in the implementer's tab. It gets the worktree's own environment, so that links in review-map open in the nvim there. */
const pane = (t: Task, label: string, ...command: string[]) => ({ block: { label, flavor: 'com.superlogical.terminal.shell', options: {
  cwd: t.worktree, interactive: true, command: ['sh', '-c', 'eval "$(mise env -s bash 2>/dev/null)"; exec "$0" "$@"', ...command],
} } });
function implementerTab(t: Task) {
  const at = paneOf(t.block_id);
  if (!at) throw new Error(`the tab of ${ref(t)} is closed`);
  return { window: at.window, call: (method: string, args: object) => run('rex', ['api', 'call', '-s', at.session, method, JSON.stringify(args)]) };
}
const isOpen = (db: DatabaseSync, t: Task, type: string) => reviewBlocks(db, t, type).some(tabAlive);

/** Sets up the implementer's tab for the human review, opening what isn't open yet: nvim on the left two thirds, the implementer on the right. */
export function openReview(db: DatabaseSync, c: Config, t: Task): string {
  if (t.status !== 'inbox') throw new Error(`${ref(t)} is ${t.status}, not in the inbox`);
  if (!tabAlive(t.block_id)) {
    launch(db, c, t, null);
    t = task(db, ref(t));
  }
  muteTab(c, t.window_id, false); // the human works here now, and may ask the implementer things
  if (!isOpen(db, t, 'review_editor_opened')) {
    const out = JSON.parse(implementerTab(t).call('session.new_split', { anchor_id: t.block_id, direction: 'horizontal', side: 'before', ratio: 2 / 3, focus: false,
      layout: pane(t, 'nvim', 'nvim', `+PrReview ${unreviewedFrom(t)}..${t.head_sha}`) }));
    event(db, t.flow, t.id, 'review_editor_opened', out.block_ids[0]);
  }
  return `Review it in the tab "${tabName(t)}": nvim on the left, the implementer on the right. For a guided walkthrough: ${CLI} review-map ${ref(t)}`;
}

/**
 * Starts pi's review-map in a minimized floating pane in the implementer's tab. Only the human asks for it. The label
 * is what cmd+b looks for (system/rex/init.lua), as with `peanut review`. With `force`, the task can be at any stage
 * that has a worktree; review-map reads the files as they are, uncommitted changes included.
 */
export function openMap(db: DatabaseSync, c: Config, t: Task, force = false): string {
  if (t.status !== 'inbox' && !force) throw new Error(`${ref(t)} is ${t.status}, not in the inbox; --force opens it anyway`);
  if (!t.worktree || !existsSync(t.worktree) || !t.session_id) throw new Error(`${ref(t)} is ${t.status} and has no worktree to review`);
  if (isOpen(db, t, 'review_opened')) return `${ref(t)}: review-map is already open; cmd+b in the tab "${tabName(t)}" shows it`;
  if (!tabAlive(t.block_id)) {
    if (t.status === 'inbox') openReview(db, c, t);
    else launch(db, c, t, null);
    t = task(db, ref(t));
  }
  const { window, call } = implementerTab(t);
  const { reviewer } = presetOf(db, c, t.flow);
  const request = `--local --base ${unreviewedFrom(t)}. The intent is stated in the spec that \`${CLI} spec ${ref(t)}\` prints. Don't change any files in this repository.`;
  const name = `review-${t.flow}-${t.id}`;
  const command = reviewer.harness === 'claude'
    // Claude Code gets the plugin for this session only; its skill is then named after the plugin.
    ? ['claude', '--model', reviewer.model, '--name', name, '--plugin-dir', c.reviewMapPlugin!, '--', `/review-map:review-map ${request}`]
    // --no-approve ignores the repo's own pi files, so pi doesn't ask to trust a new directory for every task.
    : ['pi', '--no-approve', '--model', reviewer.model, '--name', name, '--', `/skill:review-map ${request}`];
  const out = JSON.parse(call('session.new_layer', { window_id: window, bounds: [0.08, 0.06, 0.84, 0.88], focus: false,
    layout: pane(t, 'review', ...command) }));
  event(db, t.flow, t.id, 'review_opened', out.block_ids[0]);
  call('session.set_layer_state', { layer_id: out.layer_id, state: 'minimized' });
  return `${ref(t)}: review-map is starting; cmd+b in the tab "${tabName(t)}" shows and hides it`;
}

/** The task whose worktree this is, so that commands run in its tab don't need a REF. */
export function taskHere(db: DatabaseSync): Task {
  const top = tryGit(process.cwd(), 'rev-parse', '--show-toplevel');
  const all = db.prepare('SELECT flow, id, worktree FROM tasks WHERE worktree IS NOT NULL').all() as { flow: string; id: string; worktree: string }[];
  const here = all.find((t) => top && existsSync(t.worktree) && realpathSync(t.worktree) === realpathSync(top));
  if (!here) throw new Error('not in a task worktree; give FLOW/TASK');
  return task(db, `${here.flow}/${here.id}`);
}

const reviewBlocks = (db: DatabaseSync, t: Task, type: string) =>
  (db.prepare('SELECT detail FROM events WHERE flow = ? AND task = ? AND type = ?').all(t.flow, t.id, type) as { detail: string }[]).map((r) => r.detail);
const closeBlock = (id: string | null) => { if (tabAlive(id)) run('rex', ['block', 'close', id!, '-s', id!]); };
const closeMap = (db: DatabaseSync, t: Task) => reviewBlocks(db, t, 'review_opened').forEach(closeBlock);
function closeReview(db: DatabaseSync, t: Task): void {
  closeMap(db, t);
  reviewBlocks(db, t, 'review_editor_opened').forEach(closeBlock);
}

/**
 * Closes the implementer's tab, with the review panes in it. The whole window goes: the implementer's own pane may
 * have exited already, and a shell the human split off there would otherwise keep the tab open. The session ID stays,
 * so `tell` can reopen the implementer's conversation.
 */
function closeTabs(db: DatabaseSync, t: Task): void {
  closeReview(db, t);
  // Tasks started before window_id was kept: the implementer's pane still knows its window, if it is open.
  const at = paneOf(t.block_id);
  const window = t.window_id ?? at?.window;
  // With that pane gone, the window is still in the coordinator's session.
  const { coordinator_block } = db.prepare('SELECT coordinator_block FROM flows WHERE id = ?').get(t.flow) as { coordinator_block: string | null };
  const session = at?.session ?? paneOf(coordinator_block)?.session;
  const target = window ? [window, ...(session ? ['-s', session] : [])] : null;
  if (target && spawnSync('rex', ['window', 'inspect', ...target, '--json']).status === 0) run('rex', ['window', 'close', ...target]);
  closeBlock(t.block_id);
  // Forgotten, so that `wait` doesn't report a tab we closed ourselves while it is being reopened.
  db.prepare('UPDATE tasks SET block_id = NULL, window_id = NULL WHERE flow = ? AND id = ?').run(t.flow, t.id);
}

/** Trouble with panes or worktrees must not make a step that already happened look like it failed. */
function tidy(t: Task, what: () => void, problem = 'cleanup incomplete'): void {
  try { what(); } catch (e) { console.error(`${ref(t)}: ${problem}: ${(e as Error).message}`); }
}

const decide = (t: Task, text: string) => appendFileSync(join(taskDir(t.flow, t.id), 'decisions.md'), `- ${text}\n`);

export function accept(db: DatabaseSync, t: Task, quote: string): void {
  if (t.status !== 'inbox') throw new Error(`${ref(t)} is ${t.status}, not in the inbox`);
  if (assertCommitted(t) !== t.head_sha) throw new Error('the branch moved since it was submitted; it needs a new report');
  move(db, t, 'ai_review', `accepted: "${quote}"`, { accepted_sha: t.head_sha });
  decide(t, `Accepted ${t.head_sha!.slice(0, 10)}: ${quote}`);
  // The worktree stays until integration: the AI review, any fixes and the rebase need it.
  tidy(t, () => closeTabs(db, t));
}

/**
 * The human wants the work since they accepted the task thrown away, say fixes for findings they now think
 * unnecessary. The worktree goes back to the accepted commit, which passed the gate and was accepted, so it needs no
 * implementer, gate or human review again. If the AI review already read that commit, the task returns to that
 * round's triage; otherwise it waits for the AI review. The dropped commits stay reachable from the event.
 */
export function drop(db: DatabaseSync, t: Task, quote: string): string {
  if (!t.accepted_sha) throw new Error(`${ref(t)} was never accepted; there is nothing to go back to`);
  if (!['running', 'blocked', 'reported', 'gate_failed', 'gate_passed', 'inbox'].includes(t.status)) throw new Error(`${ref(t)} is ${t.status}; drop is for work after an acceptance`);
  const where = () => {
    const head = git(t.worktree!, 'rev-parse', 'HEAD');
    if (head === t.accepted_sha) throw new Error(`${ref(t)} is already at the accepted commit`);
    if (tryGit(t.worktree!, 'merge-base', '--is-ancestor', t.accepted_sha!, head) === undefined) throw new Error(`the accepted commit ${t.accepted_sha!.slice(0, 10)} is not in this branch's history any more`);
    return head;
  };
  where();
  // Then the implementer goes, so that it doesn't commit while the branch moves under it. Its session stays for "changes".
  closeTabs(db, t);
  const dirty = git(t.worktree!, 'status', '--porcelain');
  if (dirty) throw new Error(`uncommitted changes in ${t.worktree}, which drop won't discard: ask the user\n${dirty}`);
  const head = where();
  git(t.worktree!, 'reset', '--quiet', '--hard', t.accepted_sha);
  const reviewed = t.reviewed_sha === t.accepted_sha;
  move(db, t, reviewed ? 'triage' : 'ai_review', `dropped ${head.slice(0, 10)}: "${quote}"`, { head_sha: t.accepted_sha });
  decide(t, `Dropped the work after ${t.accepted_sha.slice(0, 10)} (${head.slice(0, 10)}): ${quote}`);
  if (!reviewed) return `${ref(t)}: back at ${t.accepted_sha.slice(0, 10)}; run ai-review`;
  const left = findingsOf(db, t).filter((f) => f.status !== 'rejected');
  return `${ref(t)}: back at ${t.accepted_sha.slice(0, 10)}, in round ${t.round} triage${left.length ? `; triage again with the user's words:\n${left.map((f) => `#${f.n} ${f.status} [${f.severity}] ${f.summary}`).join('\n')}` : '; approve it'}`;
}

export function takeover(db: DatabaseSync, c: Config, t: Task): void {
  event(db, t.flow, t.id, 'takeover');
  move(db, t, 'running', 'human takeover');
  if (tabAlive(t.block_id)) muteTab(c, t.window_id, false);
  // nvim stays: the human is about to work in this tab.
  tidy(t, () => closeMap(db, t));
}

// ---------- AI review ----------

export function parseReview(text: string): Finding[] {
  const out = lastJson(text, 'reviewer');
  if (!Array.isArray(out.findings)) throw new Error('the review has no findings array');
  for (const f of out.findings) {
    if (!['high', 'medium', 'low'].includes(f.severity) || !f.file || !f.summary || !f.scenario) throw new Error(`malformed finding: ${JSON.stringify(f)}`);
  }
  if (out.verdict !== 'pass' && out.verdict !== 'changes') throw new Error('the review has no verdict');
  if (out.verdict === 'changes' && !out.findings.length) throw new Error('the reviewer asked for changes without findings');
  return out.findings;
}

type Model = { harness: Harness; model: string };
const INPUT = '.taskflow-review';

/**
 * Runs a model headless, with read-only tools, in a clean export of the task's commit: no .env, no build output.
 * `files` go into ${INPUT}/ there and are named in the prompt. The output is kept in `log`.
 */
function askModel(db: DatabaseSync, c: Config, t: Task, role: 'reviewer' | 'checker', who: Model, files: Record<string, string>, instructions: string, minutes: number, log: string): string {
  const tree = mkdtempSync(join(tmpdir(), 'taskflow-review-'));
  const sessions = mkdtempSync(join(tmpdir(), 'taskflow-session-')); // pi reports its usage only in a session log
  try {
    const tar = join(tree, '.tree.tar');
    git(t.worktree!, 'archive', '-o', tar, t.head_sha!);
    run('tar', ['-xf', tar, '-C', tree]);
    rmSync(tar);
    mkdirSync(join(tree, INPUT));
    for (const [name, text] of Object.entries(files)) writeFileSync(join(tree, INPUT, name), text);
    const paths = Object.keys(files).map((f) => `${INPUT}/${f}`);
    // Read-only tools, no skills, MCP servers or kept session, in both harnesses.
    const [cmd, args, stdin] = who.harness === 'claude'
      ? ['claude', ['-p', '--model', who.model, '--no-session-persistence', '--strict-mcp-config', '--disable-slash-commands', '--tools', 'Read,Grep,Glob', '--output-format', 'json'],
        `${paths.map((f) => `<file path="${f}">\n${read(join(tree, f))}\n</file>`).join('\n\n')}\n\n${instructions}`] as const
      : ['pi', ['-p', '--session-dir', sessions, '--no-skills', '--no-mcp', '--no-approve', '--model', who.model, '--tools', 'read,grep,find,ls', ...paths.map((f) => `@${f}`), instructions], undefined] as const;
    const at = new Date();
    const r = spawnSync(cmd, [...args], { cwd: tree, input: stdin, encoding: 'utf8', timeout: minutes * 60_000, maxBuffer: 64 * 1024 * 1024 });
    const ms = Date.now() - at.getTime();
    const claude = who.harness === 'claude' ? claudeResult(c, who.model, at.toISOString(), ms, r.stdout ?? '') : null;
    const text = claude?.text ?? r.stdout ?? '';
    writeFileSync(log, `${text}\n${r.stderr ?? ''}`);
    // A failed run cost something too. Not knowing what must not lose the review.
    tidy(t, () => {
      const spent: Usage[] = claude ? (claude.usage ? [claude.usage] : [])
        : (readdirSync(sessions, { recursive: true }) as string[]).filter((f) => f.endsWith('.jsonl')).flatMap((f) => parseLog(c, 'pi', readFileSync(join(sessions, f), 'utf8')));
      const none: Usage = { at: at.toISOString(), ms, model: bare(who.model), turns: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: null };
      for (const u of spent.length ? spent : [none]) record(db, t.flow, t.id, role, basename(log), u);
    }, 'usage not recorded');
    if (r.error || r.status !== 0) throw new Error(`${who.harness} ${who.model} failed: ${r.error?.message ?? r.stderr.trim().slice(-500)}`);
    return text;
  } finally { for (const d of [tree, sessions]) rmSync(d, { recursive: true, force: true }); }
}

function lastJson(text: string, what: string): any {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end < start) throw new Error(`the ${what} returned no JSON`);
  return JSON.parse(text.slice(start, end + 1));
}

/** What the owner decided, for the flow and for this task: neither model may relitigate it. */
const decisions = (t: Task) => [read(join(flowDir(t.flow), 'notes.md')), read(join(taskDir(t.flow, t.id), 'decisions.md'))].filter(Boolean).join('\n') || 'None.\n';
const diff = (t: Task, from: string) => run('git', ['diff', '--no-color', '--no-ext-diff', `${from}..${t.head_sha}`], t.worktree!);

/** The reviewer sees the spec, the decisions and the diff, not the implementer's report. */
export async function aiReview(db: DatabaseSync, c: Config, t: Task): Promise<Finding[]> {
  if (t.status !== 'ai_review') throw new Error(`${ref(t)} is ${t.status}, not ai_review`);
  if (assertCommitted(t) !== t.head_sha) throw new Error('the branch moved since it was checked');
  const dir = taskDir(t.flow, t.id);
  const round = t.round + 1;
  const { reviewer } = presetOf(db, c, t.flow);
  const files = { 'spec.md': spec(t), 'decisions.md': decisions(t), 'change.diff': diff(t, t.base_sha!) };
  const out = askModel(db, c, t, 'reviewer', reviewer, files, read(join(REFS, 'reviewer.md')), c.reviewer.timeoutMinutes, join(dir, `review-${round}.txt`));
  const findings = parseReview(out);
  tx(db, () => findings.forEach((f, i) => db.prepare('INSERT OR REPLACE INTO findings (flow, task, round, n, severity, file, line, summary, scenario) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(t.flow, t.id, round, i + 1, f.severity, f.file, f.line ?? null, f.summary, f.scenario)));
  move(db, t, 'triage', `round ${round}: ${findings.length} findings`, { round, reviewed_sha: t.head_sha });
  if (!findings.length) approve(db, task(db, ref(t)));
  return findings;
}

// ---------- check: reading for the coordinator ----------

type Check = { verdict: 'submit' | 'changes'; complexity: Level; summary: string; changes: string[] };
type Verdict = { n: number; status: 'confirmed' | 'rejected' | 'escalated'; reason: string };

export function parseCheck(text: string): Check {
  const out = lastJson(text, 'checker');
  if (!['submit', 'changes'].includes(out.verdict)) throw new Error('the check has no verdict');
  if (!LEVELS.includes(out.complexity)) throw new Error(`the check's complexity is ${LEVELS.join(', ')}`);
  if (!Array.isArray(out.changes) || out.changes.some((x: unknown) => typeof x !== 'string' || !x.trim())) throw new Error('the check needs a changes list');
  if (out.verdict === 'changes' && !out.changes.length) throw new Error('the checker asked for changes without saying which');
  if (out.verdict === 'submit' && (typeof out.summary !== 'string' || !out.summary.trim())) throw new Error('the check has no summary');
  return out;
}

export function parseVerdicts(text: string, open: number[]): Verdict[] {
  const out = lastJson(text, 'checker');
  if (!Array.isArray(out.findings)) throw new Error('the check has no findings array');
  for (const v of out.findings) {
    if (!open.includes(v.n) || !['confirmed', 'rejected', 'escalated'].includes(v.status) || !v.reason) throw new Error(`malformed verdict: ${JSON.stringify(v)}`);
  }
  const missing = open.filter((n) => !out.findings.some((v: Verdict) => v.n === n));
  if (missing.length) throw new Error(`the check left out finding ${missing.map((n) => `#${n}`).join(', ')}`);
  return out.findings;
}

/**
 * Reads what the coordinator would otherwise read itself, so it keeps the verdict and not the diff. After the gate:
 * the spec, report and diff, and on later rounds what changed since the last check. In triage: each open finding
 * against the code. It decides nothing: the coordinator acts on the result.
 */
export function check(db: DatabaseSync, c: Config, t: Task): string {
  if (!['gate_passed', 'triage'].includes(t.status)) throw new Error(`${ref(t)} is ${t.status}; check runs after the gate, or on findings in triage`);
  if (assertCommitted(t) !== t.head_sha) throw new Error('the branch moved since it was reported');
  const dir = taskDir(t.flow, t.id);
  const n = readdirSync(dir).filter((f) => /^check-\d+\.txt$/.test(f)).length + 1;
  const { checker } = presetOf(db, c, t.flow);
  const minutes = c.checker?.timeoutMinutes ?? c.reviewer.timeoutMinutes;
  const instructions = read(join(REFS, 'checker.md'));
  const files: Record<string, string> = { 'spec.md': spec(t), 'decisions.md': decisions(t), 'change.diff': diff(t, t.base_sha!) };

  if (t.status === 'triage') {
    const open = findingsOf(db, t).filter((f) => f.status === 'open');
    if (!open.length) throw new Error(`${ref(t)} has no open findings`);
    files['findings.json'] = JSON.stringify(open.map(({ n, severity, file, line, summary, scenario }) => ({ n, severity, file, line, summary, scenario })), null, 2);
    const out = askModel(db, c, t, 'checker', checker, files, `${instructions}\n\nYour job this time: the findings.`, minutes, join(dir, `check-${n}.txt`));
    const verdicts = parseVerdicts(out, open.map((f) => f.n));
    event(db, t.flow, t.id, 'checked', `findings: ${verdicts.map((v) => `#${v.n} ${v.status}`).join(', ')}`);
    return verdicts.map((v) => `#${v.n} ${v.status}: ${v.reason}\n   (${open.find((f) => f.n === v.n)!.summary})`).join('\n');
  }

  files['report.md'] = read(join(dir, 'report.md'));
  const fb = readdirSync(dir).filter((f) => /^feedback-\d+\.md$/.test(f)).length;
  if (fb) files['feedback.md'] = read(join(dir, `feedback-${fb}.md`));
  const since = t.checked_sha && t.checked_sha !== t.head_sha && tryGit(t.worktree!, 'merge-base', '--is-ancestor', t.checked_sha, t.head_sha!) !== undefined ? t.checked_sha : null;
  if (since) {
    files['since-last-check.diff'] = diff(t, since);
    const last = readdirSync(dir).filter((f) => /^check-\d+\.json$/.test(f)).sort((a, b) => parseInt(a.slice(6)) - parseInt(b.slice(6))).at(-1);
    if (last) files['last-check.json'] = read(join(dir, last));
  }
  const out = askModel(db, c, t, 'checker', checker, files, `${instructions}\n\nYour job this time: the work.`, minutes, join(dir, `check-${n}.txt`));
  const r = parseCheck(out);
  writeFileSync(join(dir, `check-${n}.json`), JSON.stringify(r, null, 2));
  const planned = r.complexity === t.complexity ? '' : ` (planned ${t.complexity})`;
  tx(db, () => {
    db.prepare('UPDATE tasks SET checked_sha = ? WHERE flow = ? AND id = ?').run(t.head_sha, t.flow, t.id);
    event(db, t.flow, t.id, 'checked', `${t.head_sha!.slice(0, 10)}: ${r.verdict}`);
  });
  const scope = since ? `changes since ${since.slice(0, 10)}` : 'the whole task';
  if (r.verdict === 'changes') {
    const file = join(dir, 'check-changes.md');
    writeFileSync(file, r.changes.map((x) => `- ${x}`).join('\n') + '\n');
    return `${ref(t)}: changes (read ${scope})\n${r.changes.map((x) => `- ${x}`).join('\n')}\nto send them: changes ${ref(t)} --file ${file}`;
  }
  const file = join(dir, 'check-summary.md');
  writeFileSync(file, `${r.summary.trim()}\n`);
  return `${ref(t)}: submit, complexity ${r.complexity}${planned} (read ${scope})${r.changes.length ? `\nminor, not blocking:\n${r.changes.map((x) => `- ${x}`).join('\n')}` : ''}\nsummary: ${file}\nto submit: submit ${ref(t)} --complexity ${r.complexity} --file ${file}`;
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
  const repo = c.repos[t.repo].path;
  const branch = flowBranch(t.flow);
  const merged = await withLock(db, `integrate-${t.repo}-${t.flow}`, async () => {
    if (assertCommitted(t) !== t.reviewed_sha) throw new Error('the branch is not at the reviewed commit');
    const onto = flowTip(c, t.repo, t.flow);
    if (!onto) throw new Error(`${branch} is gone from ${repo}`);
    const log = join(taskDir(t.flow, t.id), 'integrate.log');
    if (onto !== t.base_sha) {
      try { git(t.worktree!, 'rebase', '--onto', onto, t.base_sha!); } catch (e) {
        tryGit(t.worktree!, 'rebase', '--abort');
        throw new Error(`rebase onto ${branch} conflicts; send it back with "changes"\n${(e as Error).message}`);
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
    // A contract task in a repo that exports nothing (a single-repo flow) lands like any other: no snapshot, no new version.
    const exports = t.category === 'contract' && !!c.repos[t.repo].contract;
    const v = flowVersion(db, t.flow) + 1;
    if (exports) await snapshotContract(c, t.repo, t.worktree!, contractDir(t.flow, v), log);
    // The task sits on the branch's tip and was checked there, so its tree is the squashed result: no checkout needed.
    const head = git(t.worktree!, 'rev-parse', 'HEAD');
    if (git(repo, 'rev-parse', `${head}^{tree}`) === git(repo, 'rev-parse', `${onto}^{tree}`)) throw new Error(`${ref(t)} changes nothing on ${branch}`);
    const sha = run('git', ['commit-tree', `${head}^{tree}`, '-p', onto, '-F', '-'], repo, message).trim();
    advance(repo, branch, sha, onto);
    if (exports) db.prepare('UPDATE flows SET contract_version = ? WHERE id = ?').run(v, t.flow);
    move(db, t, 'integrated', sha.slice(0, 10), { merged_sha: sha });
    return sha;
  });
  tidy(t, () => cleanup(db, c, task(db, ref(t))));
  return merged;
}

/** The human ran feat/FLOW in both repos. A pass completes the task; a failure keeps it waiting for fix tasks. */
export function verify(db: DatabaseSync, c: Config, t: Task, outcome: string, note: string): string {
  if (t.category !== 'integration') throw new Error(`${ref(t)} is ${t.category}; verify is for integration tasks`);
  if (!['pass', 'fail'].includes(outcome)) throw new Error('the outcome is pass or fail');
  if (!t.ready) throw new Error(`${ref(t)} isn't ready (${t.status}; needs ${t.deps.join(', ') || 'plan approval'})`);
  if (outcome === 'fail' && !note) throw new Error('say what broke');
  const at = Object.keys(c.repos).map((r) => `${r} ${flowTip(c, r, t.flow)?.slice(0, 10) ?? 'none'}`).join(', ');
  const text = `${at}${note ? `: ${note}` : ''}`;
  if (outcome === 'pass') move(db, t, 'integrated', `passed at ${text}`);
  else tx(db, () => event(db, t.flow, t.id, 'integration_failed', `at ${text}`));
  decide(t, `Integration ${outcome === 'pass' ? 'passed' : 'failed'} at ${text}`);
  return `${ref(t)}: ${outcome === 'pass' ? 'integrated' : 'failed; the coordinator plans fixes'}`;
}

export type Commit = { repo: string; sha: string; at: string; subject: string; added: number; removed: number };
/** What is on each repo's feature branch and not on its base, newest first. Read from git, so it includes commits made by hand. */
export function commits(c: Config, flow: string): Commit[] {
  return Object.entries(c.repos).flatMap(([repo, r]) => {
    const log = tryGit(r.path, 'log', '--first-parent', '--shortstat', '--format=%x1e%H%x1f%cI%x1f%s%x1f', `refs/heads/${flowBranch(flow)}`, '--not', r.base, '--');
    return (log ?? '').split('\x1e').slice(1).map((entry) => {
      const [sha, at, subject, stat] = entry.split('\x1f');
      const count = (word: string) => Number(stat.match(new RegExp(`(\\d+) ${word}`))?.[1] ?? 0);
      return { repo, sha, at, subject, added: count('insertion'), removed: count('deletion') };
    });
  });
}

/**
 * Records what the user decided in conversation, so that compacting or restarting the coordinator loses nothing.
 * A flow's notes go to `ls`; a task's join its decisions. The checker and the AI reviewer see both.
 */
export function note(db: DatabaseSync, target: string, text: string): string {
  const line = text.replace(/\s*\n\s*/g, ' ').trim();
  if (target.includes('/')) {
    const t = task(db, target);
    decide(t, `Noted: ${line}`);
    event(db, t.flow, t.id, 'note', line);
    return `${ref(t)}: noted`;
  }
  tasks(db, target); // the flow exists
  appendFileSync(join(flowDir(target), 'notes.md'), `- ${line}\n`);
  event(db, target, null, 'note', line);
  return `${target}: noted`;
}
export const notes = (flow: string) => read(join(flowDir(flow), 'notes.md')).trim();

/** A task in a few lines: what the coordinator needs, not every column. */
export function showTask(db: DatabaseSync, t: Task): string {
  const sha = (s: string | null) => s?.slice(0, 10) ?? '-';
  const dir = taskDir(t.flow, t.id);
  const files = existsSync(dir) ? readdirSync(dir).sort().join(' ') : '';
  const lines = [
    `${ref(t)}  ${t.status}  ${t.repo} ${t.category}/${t.actual_complexity ?? t.complexity}${t.sensitive ? ' sensitive' : ''}${t.stale ? ' STALE CONTRACT' : ''}  ${t.title}`,
    `deps ${t.deps.join(', ') || 'none'}${t.harness ? ` · implementer ${t.harness} ${t.model}` : ''} · round ${t.round}`,
    `commits base ${sha(t.base_sha)} head ${sha(t.head_sha)} checked ${sha(t.checked_sha)} accepted ${sha(t.accepted_sha)} reviewed ${sha(t.reviewed_sha)} merged ${sha(t.merged_sha)}`,
  ];
  if (t.worktree && existsSync(t.worktree)) lines.push(`worktree ${t.worktree} (${t.branch})`);
  if (t.block_id) lines.push(`tab ${t.block_id}`);
  lines.push(`files ${dir}: ${files}`);
  for (const f of findingsOf(db, t)) lines.push(`#${f.n} ${f.status} [${f.severity}] ${f.file}${f.line ? `:${f.line}` : ''} ${f.summary}${f.reason ? ` (${f.reason})` : ''}`);
  return lines.join('\n');
}

export function message(db: DatabaseSync, c: Config, t: Task, text: string): void {
  if (!['running', 'blocked'].includes(t.status)) throw new Error(`${ref(t)} is ${t.status}; use "changes" to send it back`);
  if (t.status === 'blocked') move(db, t, 'running', 'unblocked');
  tell(db, c, t, text.replace(/\s*\n\s*/g, ' '));
}

export function cleanup(db: DatabaseSync, c: Config, t: Task): void {
  if (!['integrated', 'cancelled'].includes(t.status)) throw new Error(`${ref(t)} is ${t.status}`);
  tidy(t, () => collect(db, c, t.flow, t.id), 'usage not recorded'); // while the session logs are surely there
  // Tabs first: a shell left in a removed worktree fails at every prompt.
  closeTabs(db, t);
  if (t.worktree && existsSync(t.worktree)) git(c.repos[t.repo].path, 'worktree', 'remove', t.worktree);
  // An integrated task's work is on the feature branch, as one commit. A cancelled task's is nowhere else.
  const gone = t.status === 'integrated' && !!t.branch && tryGit(c.repos[t.repo].path, 'branch', '-D', t.branch) !== undefined;
  event(db, t.flow, t.id, 'cleaned_up', `branch ${t.branch} ${gone ? 'deleted' : 'kept'}`);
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
    const checked = db.prepare(`SELECT e.task, e.type, e.detail FROM events e JOIN tasks t ON t.flow = e.flow AND t.id = e.task
      WHERE e.flow = ? AND e.id > ? AND t.category = 'integration' AND e.type IN ('integrated', 'integration_failed') ORDER BY e.id`).all(flow, since) as { task: string; type: string; detail: string }[];
    for (const e of checked) news.push(`${flow}/${e.task} ${e.type === 'integrated' ? 'integration passed' : 'integration failed'}: ${e.detail}`);
    if (news.length) return `${news.join('\n')}\nnext: --since ${last}`;
    if (Date.now() > until) return `nothing yet; running: ${all.filter((t) => t.status === 'running').map(ref).join(', ') || 'none'}\nnext: --since ${last}`;
    await new Promise((r) => setTimeout(r, 3000));
  }
}
