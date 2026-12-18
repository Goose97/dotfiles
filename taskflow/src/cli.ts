import { mkdirSync, readFileSync } from 'node:fs';
import { parseArgs, styleText } from 'node:util';
import { spawnSync } from 'node:child_process';
import { flowDir, loadConfig, taskDir } from './config.ts';
import { LEVELS, type Level } from './matrix.ts';
import * as ops from './ops.ts';
import { startUi } from './server.ts';
import { event, importPlan, move, open, type Plan, type Task, task, tasks, tx, withLock } from './store.ts';

const HELP = `peanut taskflow: plan, dispatch, review and integrate agent tasks. REF is FLOW/TASK; "-" reads stdin.

Plan        plan import PLAN.json            add or replace draft tasks
            plan approve FLOW --quote TEXT   the human approved every draft task
            ls [FLOW] [--json]               every flow and its tasks; show REF prints a task's files and findings
Implement   start REF...                     worktree, setup, contract, Rex tab (slow: run in background)
            wait FLOW [--since N] [--minutes 30]   until a task is reported or blocked
            message REF TEXT                 tell a running or blocked implementer something
            resume REF                       reopen a closed tab
Worker      brief REF | spec REF | feedback REF   print instructions and spec, the spec, the latest feedback
            report REF --file F|-            commit first; hands the work back
            block REF REASON                 stop and ask
            lock NAME -- COMMAND...          run while holding a shared resource
Review      gate REF                         run the checks
            submit REF --complexity L --file F|- [--behavior-unchanged WHY]
            review REF                       reopen the review panes in the implementer's tab; submit opens them
            review-map [REF] [--force]       the human wants pi's guided walkthrough; REF defaults to this worktree's
                                             task. --force: even if it isn't waiting for review
            accept REF --quote TEXT          the human accepted it; closes its tab
            changes REF --file F|-           send it back
            takeover REF                     the human works in the tab
            ai-review REF                    adversarial review by the other model
            triage REF N confirmed|rejected|escalated --reason TEXT
            approve REF                      every finding is dealt with
Integrate   integrate REF --file MSG|-       rebase, recheck, one squashed commit on feat/FLOW, then cleanup
            contract apply REF               move a task to the latest contract
            contract ack REF --reason TEXT   an integrated task needs no change for it
            cancel REF --quote TEXT          then cleanup REF removes the worktree and tab
UI          ui [FLOW] [--open] [--port N]   keeps running; says so and exits if it is already up`;

const argv = process.argv.slice(2);
const dash = argv[0] === 'lock' ? argv.indexOf('--') : -1;
const rest = dash >= 0 ? argv.slice(dash + 1) : [];
const { positionals: [cmd, ...args], values: o } = parseArgs({
  args: dash >= 0 ? argv.slice(0, dash) : argv,
  allowPositionals: true,
  options: {
    quote: { type: 'string' }, file: { type: 'string' }, reason: { type: 'string' }, since: { type: 'string' }, minutes: { type: 'string' },
    complexity: { type: 'string' }, 'behavior-unchanged': { type: 'string' }, port: { type: 'string' }, open: { type: 'boolean' }, json: { type: 'boolean' }, force: { type: 'boolean', short: 'f' }, help: { type: 'boolean', short: 'h' },
  },
});

const need = (v: string | undefined, what: string): string => {
  if (!v?.trim()) throw new Error(`missing ${what}`);
  return v;
};
const body = () => {
  const f = need(o.file, '--file');
  return need(readFileSync(f === '-' ? 0 : f, 'utf8'), 'text in --file');
};

async function main(): Promise<void> {
  if (!cmd || o.help || cmd === 'help') return console.log(HELP);
  const c = loadConfig();
  const db = open();
  const t = () => task(db, need(args[0], 'FLOW/TASK'));
  const done = (r: string) => console.log(`${r}: ${task(db, r).status}`);

  switch (cmd) {
    case 'plan': {
      if (args[0] === 'import') {
        const plan: Plan = JSON.parse(readFileSync(need(args[1], 'PLAN.json'), 'utf8'));
        importPlan(db, plan, Object.keys(c.repos));
        mkdirSync(flowDir(plan.flow), { recursive: true });
        ops.writeSpecs(plan);
        return printFlow(plan.flow);
      }
      if (args[0] !== 'approve') throw new Error('use plan import or plan approve');
      const flow = need(args[1], 'FLOW');
      const quote = need(o.quote, '--quote');
      const drafts = tasks(db, flow).filter((x) => x.status === 'draft');
      if (!drafts.length) throw new Error('no draft tasks');
      event(db, flow, null, 'plan_approved', quote);
      for (const d of drafts) move(db, d, 'planned', 'plan approved');
      return printFlow(flow);
    }
    case 'status': // its old name, for sessions that started before the rename
    case 'ls': {
      const flows = args[0] ? [args[0]] : (db.prepare('SELECT id FROM flows ORDER BY created_at DESC').all() as { id: string }[]).map((f) => f.id);
      if (o.json) return console.log(JSON.stringify(flows.map((f) => ({ flow: f, tasks: tasks(db, f) })), null, 2));
      return flows.forEach(printFlow);
    }
    case 'show': {
      const x = t();
      console.log(JSON.stringify({ ...x, dir: taskDir(x.flow, x.id), findings: ops.findingsOf(db, x) }, null, 2));
      return;
    }
    case 'start': {
      let failed = false;
      for (const r of args) {
        try { await ops.start(db, c, task(db, r)); done(r); } catch (e) { failed = true; console.error(`${r}: ${(e as Error).message}`); }
      }
      if (failed) process.exitCode = 1;
      return;
    }
    case 'wait': return console.log(await ops.wait(db, need(args[0], 'FLOW'), Number(o.since ?? 0), Number(o.minutes ?? 30)));
    case 'message': ops.message(db, c, t(), need(args.slice(1).join(' '), 'TEXT')); return;
    case 'resume': {
      const x = t();
      if (x.status !== 'running' || !x.session_id) throw new Error(`${args[0]} has no running session`);
      if (ops.tabAlive(x.block_id)) throw new Error('its tab is still open');
      ops.launch(db, c, x, 'Your tab was closed. Check git status and the spec, then continue where you left off.');
      return;
    }
    case 'brief': return console.log(ops.brief(t()));
    case 'spec': return console.log(ops.spec(t()));
    case 'feedback': return console.log(ops.feedback(t()));
    case 'report': ops.report(db, t(), body()); return done(args[0]);
    case 'block': move(db, t(), 'blocked', need(args.slice(1).join(' '), 'REASON')); return done(args[0]);
    case 'lock': {
      if (!rest.length) throw new Error('missing -- COMMAND');
      process.exitCode = await withLock(db, need(args[0], 'NAME'), () => spawnSync(rest[0], rest.slice(1), { stdio: 'inherit' }).status ?? 1);
      return;
    }
    case 'gate': {
      if (!(await ops.gate(db, c, t()))) process.exitCode = 1;
      const x = t();
      return console.log(`${args[0]}: ${x.status} (${taskDir(x.flow, x.id)}/gate.log)`);
    }
    case 'submit': {
      const level = need(o.complexity, '--complexity') as Level;
      if (!LEVELS.includes(level)) throw new Error(`complexity is ${LEVELS.join(', ')}`);
      return console.log(ops.submit(db, c, t(), level, body(), o['behavior-unchanged']));
    }
    case 'review-map': return console.log(ops.openMap(db, c, args[0] ? t() : ops.taskHere(db), o.force));
    case 'review': return console.log(ops.openReview(db, c, t()));
    case 'accept': ops.accept(db, t(), need(o.quote, '--quote')); return done(args[0]);
    case 'changes': ops.changes(db, c, t(), body()); return done(args[0]);
    case 'takeover': ops.takeover(db, t()); return done(args[0]);
    case 'ai-review': {
      const found = await ops.aiReview(db, c, t());
      found.forEach((f, i) => console.log(`#${i + 1} [${f.severity}] ${f.file}${f.line ? `:${f.line}` : ''} ${f.summary}\n   ${f.scenario}`));
      return done(args[0]);
    }
    case 'triage': ops.triage(db, t(), Number(args[1]), args[2], need(o.reason, '--reason')); return;
    case 'approve': ops.approve(db, t()); return done(args[0]);
    case 'integrate': return console.log(await ops.integrate(db, c, t(), body()));
    case 'contract': {
      const x = task(db, need(args[1], 'FLOW/TASK'));
      if (args[0] === 'ack') {
        if (x.status !== 'integrated') throw new Error('ack is for integrated tasks; use apply');
        const reason = need(o.reason, '--reason');
        return tx(db, () => {
          db.prepare('UPDATE tasks SET contract_version = (SELECT contract_version FROM flows WHERE id = ?) WHERE flow = ? AND id = ?').run(x.flow, x.flow, x.id);
          event(db, x.flow, x.id, 'contract_acknowledged', reason);
        });
      }
      if (args[0] !== 'apply') throw new Error('use contract apply or contract ack');
      if (['integrated', 'cancelled', 'draft', 'planned'].includes(x.status)) throw new Error(`${args[1]} is ${x.status}`);
      await ops.updateContract(db, c, x);
      const text = 'The API contract changed and the generated code in this worktree was updated. Adapt your work, rerun the tests and report again.';
      const now = task(db, args[1]);
      if (['running', 'blocked'].includes(now.status)) ops.message(db, c, now, text);
      else ops.changes(db, c, now, text);
      return done(args[1]);
    }
    case 'cancel': move(db, t(), 'cancelled', need(o.quote, '--quote')); return done(args[0]);
    case 'cleanup': return ops.cleanup(db, c, t());
    case 'ui': return startUi(db, c, Number(o.port ?? c.port), args[0], o.open);
    default: throw new Error(`unknown command "${cmd}"\n\n${HELP}`);
  }

  /** The same meaning as in the UI. styleText leaves the color out when the output isn't a terminal. */
  function color(x: Task): 'red' | 'yellow' | 'green' | 'gray' | 'blue' {
    if (x.stale || x.status === 'gate_failed') return 'red';
    const escalated = x.status === 'triage' && ops.findingsOf(db, x).some((f) => f.status === 'escalated');
    if (['draft', 'inbox', 'blocked'].includes(x.status) || escalated) return 'yellow';
    if (x.status === 'integrated') return 'green';
    return x.status === 'cancelled' || (x.status === 'planned' && !x.ready) ? 'gray' : 'blue';
  }

  function printFlow(flow: string): void {
    console.log(`\n${styleText('bold', flow)}`);
    for (const x of tasks(db, flow)) {
      const flags = [x.ready && 'READY', x.stale && 'STALE CONTRACT', x.sensitive && 'sensitive'].filter(Boolean).join(' ');
      console.log(`  ${x.id.padEnd(14)} ${styleText(color(x), x.status.padEnd(12))} ${x.repo.padEnd(7)} ${`${x.category}/${x.actual_complexity ?? x.complexity}`.padEnd(19)} ${x.title}${x.deps.length ? `  ← ${x.deps.join(', ')}` : ''} ${flags}`);
    }
  }
}

main().catch((e) => { console.error(`error: ${(e as Error).message}`); process.exitCode = 1; });
