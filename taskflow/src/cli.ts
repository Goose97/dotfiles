import { mkdirSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs, styleText } from 'node:util';
import { spawn, spawnSync } from 'node:child_process';
import { choosePreset, flowDir, type Preset, stateDir, taskDir } from './config.ts';
import { LEVELS, type Level } from './matrix.ts';
import * as ops from './ops.ts';
import * as quiet from './quiet.ts';
import { guide } from './guide.ts';
import { currentHarness } from './harness/index.ts';
import { act, emit, emitTask, flush } from './hooks.ts';
import { loadConfig } from './load.ts';
import { modelNamed, nameOf } from './routing.ts';
import { startUi } from './server.ts';
import { type Group, GROUPS, table, taskStats } from './stats.ts';
import { event, importPlan, move, open, type Plan, type Task, task, tasks, tx, withLock } from './store.ts';

const HELP = `taskflow: plan, dispatch, review and integrate agent tasks. REF is FLOW/TASK; "-" reads stdin.

Setup       guide                            how your harness, tabs and repos work here. Read it first
Plan        plan import PLAN.json [--preset NAME]   add or replace draft tasks. The preset says who implements and
                                             reviews: for a new flow, by default the one made for the harness running
                                             this; for an existing one, --preset changes it for tasks not started yet.
            presets                          the presets in your config, the models and which tasks they get
            assign REF MODEL                 another implementer. A started task goes on in a new session, with the
                                             next changes or message
            plan approve FLOW --quote TEXT   the human approved every draft task
            ls [FLOW] [--json]               every flow and its tasks, and the user's notes
            show REF [--json]                a task's commits, tab, files and findings; --json: every field
            note FLOW|REF TEXT               record a decision the user made in conversation
            needs-user FLOW TEXT             you are stopping for the user, for something no task's state shows:
                                             your tab notifies them at the end of this turn. Run it last
Implement   start REF...                     worktree, setup, contract, tab (slow: run in background)
            wait FLOW [--since N] [--minutes 30]   until a task is reported or blocked, or an integration is verified
            peek REF                         the end of what the implementer's screen shows
            message REF TEXT                 tell a running or blocked implementer something
            resume REF                       reopen a closed tab
Worker      brief REF | spec REF | feedback REF   print instructions and spec, the spec, the latest feedback
            report REF --file F|-            commit first; hands the work back
            block REF REASON                 stop and ask
            lock NAME -- COMMAND...          run while holding a shared resource
Review      gate REF [--no-check]            run the checks; when they pass, check runs too (slow: background)
            check REF                        a model reads the work for you: after the gate, a verdict, complexity
                                             and a summary file; in triage, a status for each finding
            submit REF --complexity L --file F|- [--behavior-unchanged WHY]
            review REF                       reopen the review panes in the implementer's tab; submit opens them
            accept REF --quote TEXT          the human accepted it; closes its tab
            changes REF --file F|-           send it back
            takeover REF                     the human works in the tab
            drop REF --quote TEXT            the human wants the work since they accepted it thrown away: back to
                                             the accepted commit, and to triage if the AI review already read it
            ai-review REF                    adversarial review by the other model
            triage REF N confirmed|rejected|escalated --reason TEXT
            approve REF                      every finding is dealt with
Integrate   integrate REF --file MSG|-       rebase, recheck, one squashed commit on feat/FLOW, then cleanup
            verify REF pass|fail [NOTE...]   the human ran feat/FLOW for an integration task; fail needs a note
            contract apply REF               move a task to the latest contract
            contract ack REF --reason TEXT   an integrated task needs no change for it
            cancel REF --quote TEXT          then cleanup REF removes the worktree and tab
Learn       stats [FLOW] [--by model|complexity|category|task] [--json]   cost, time, rounds and findings per model,
                                             over integrated tasks
UI          ui [FLOW] [--open] [--port N] [--detach]   keeps running; says so and exits if it is already up.
                                             --detach: runs on by itself, for harnesses without background commands`;

const argv = process.argv.slice(2);
const dash = argv[0] === 'lock' ? argv.indexOf('--') : -1;
const rest = dash >= 0 ? argv.slice(dash + 1) : [];
const { positionals: [cmd, ...args], values: o } = parseArgs({
  args: dash >= 0 ? argv.slice(0, dash) : argv,
  allowPositionals: true,
  options: {
    quote: { type: 'string' }, file: { type: 'string' }, reason: { type: 'string' }, since: { type: 'string' }, minutes: { type: 'string' },
    complexity: { type: 'string' }, 'behavior-unchanged': { type: 'string' }, port: { type: 'string' }, by: { type: 'string' }, preset: { type: 'string' }, detach: { type: 'boolean' }, open: { type: 'boolean' }, json: { type: 'boolean' }, force: { type: 'boolean', short: 'f' }, 'no-check': { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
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

/** Commands with which the coordinator acts on what the user told it, which settles a needs-user. */
const ANSWERS = ['note', 'message', 'plan', 'accept', 'takeover', 'cancel', 'drop', 'triage', 'integrate', 'resume', 'assign'];

async function main(): Promise<void> {
  if (!cmd || o.help || cmd === 'help') {
    console.log(HELP);
    // Help has to work before there is a config, and when it is broken.
    const own = await loadConfig().then((c) => Object.entries(c.reviewCommands ?? {}), () => []);
    if (own.length) console.log(`Your own    ${own.map(([name, x]) => `${`${name} [REF] [--force]`.padEnd(32)} ${x.help}`).join('\n            ')}`);
    return;
  }
  const c = await loadConfig();
  const db = open();
  /** The flow whose `wait` returned: its coordinator starts a new turn. */
  let turnOver: string | undefined;
  try { return await command(); } finally {
    // Whatever the command did to the flow, the hooks hear of it. Trouble here must not turn the command into a failure.
    try {
      if (ANSWERS.includes(cmd)) quiet.answered(db);
      quiet.sync(db, turnOver);
    } catch (e) { console.error(`taskflow: couldn't tell what waits on the user: ${(e as Error).message}`); }
    await flush(db);
  }

  async function command(): Promise<void> {
  const t = () => task(db, need(args[0], 'FLOW/TASK'));
  const done = (r: string) => console.log(`${r}: ${task(db, r).status}`);

  switch (cmd) {
    case 'plan': {
      if (args[0] === 'import') {
        const plan: Plan = JSON.parse(readFileSync(need(args[1], 'PLAN.json'), 'utf8'));
        const isNew = !db.prepare('SELECT 1 FROM flows WHERE id = ?').get(plan.flow);
        const preset = isNew || o.preset ? choosePreset(c, o.preset) : null;
        for (const p of plan.tasks ?? []) if (p.implementer) modelNamed(c, p.implementer);
        importPlan(db, plan, Object.keys(c.repos));
        if (preset) db.prepare('UPDATE flows SET preset = ? WHERE id = ?').run(preset, plan.flow);
        ops.assignModels(db, c, plan, !!preset);
        quiet.coordinatorIsHere(db, plan.flow);
        mkdirSync(flowDir(plan.flow), { recursive: true });
        ops.writeSpecs(plan);
        if (isNew) emit('flow.created', { flow: plan.flow, coordinator: act('coordinator.here') });
        return printFlow(plan.flow);
      }
      if (args[0] !== 'approve') throw new Error('use plan import or plan approve');
      const flow = need(args[1], 'FLOW');
      const quote = need(o.quote, '--quote');
      const drafts = tasks(db, flow).filter((x) => x.status === 'draft');
      if (!drafts.length) throw new Error('no draft tasks');
      quiet.coordinatorIsHere(db, flow);
      event(db, flow, null, 'plan_approved', quote);
      for (const d of drafts) move(db, d, 'planned', 'plan approved');
      emit('plan.approved', { flow, detail: quote });
      return printFlow(flow);
    }
    case 'status': // its old name, for sessions that started before the rename
    case 'ls': {
      const flows = args[0] ? [args[0]] : (db.prepare('SELECT id FROM flows ORDER BY created_at DESC').all() as { id: string }[]).map((f) => f.id);
      if (o.json) return console.log(JSON.stringify(flows.map((f) => ({ flow: f, tasks: tasks(db, f) })), null, 2));
      return flows.forEach(printFlow);
    }
    case 'guide': return console.log(guide(c));
    case 'peek': return console.log(ops.peek(t()));
    case 'presets': {
      const here = currentHarness();
      for (const [name, p] of Object.entries(c.presets)) {
        const marks = [name === c.defaultPreset && 'default', p.coordinator === here && `made for this harness (${here})`].filter(Boolean).join(', ');
        console.log(`${name.padEnd(10)} coordinator ${p.coordinator} · implementer ${implementerOf(p)} · reviewer ${p.reviewer.harness} ${p.reviewer.model} · checker ${p.checker.harness} ${p.checker.model}${marks ? `  (${marks})` : ''}`);
      }
      if (c.models) console.log(`models: ${Object.entries(c.models).map(([n, m]) => `${n} (${m.harness} ${m.model})`).join(', ')}`);
      if (c.routing) console.log(`routing: ${LEVELS.map((l) => `${l}: ${c.routing!.tiers[l].join(' or ')}`).join(' · ')} · as high: sensitive, ${c.routing.alwaysHigh.join(', ')}`);
      return;
    }
    case 'assign': return console.log(ops.assign(db, c, t(), need(args[1], 'MODEL')));
    case 'stats': {
      const by = (o.by ?? 'model') as Group;
      if (!GROUPS.includes(by)) throw new Error(`--by is ${GROUPS.join(', ')}`);
      if (args[0]) tasks(db, args[0]); // the flow exists
      const all = taskStats(db, c, args[0]);
      return console.log(o.json ? JSON.stringify(all, null, 2) : table(all, by));
    }
    case 'show': {
      const x = t();
      if (!o.json) return console.log(ops.showTask(db, x));
      console.log(JSON.stringify({ ...x, dir: taskDir(x.flow, x.id), findings: ops.findingsOf(db, x) }, null, 2));
      return;
    }
    case 'needs-user': {
      const flow = need(args[0], 'FLOW');
      const said = quiet.needsUser(db, flow, need(args.slice(1).join(' '), 'TEXT'));
      quiet.coordinatorIsHere(db, flow);
      return console.log(said);
    }
    case 'note': return console.log(ops.note(db, need(args[0], 'FLOW or FLOW/TASK'), need(args.slice(1).join(' '), 'TEXT')));
    case 'check': return console.log(ops.check(db, c, t()));
    case 'start': {
      let failed = false;
      for (const r of args) {
        try { const x = task(db, r); quiet.coordinatorIsHere(db, x.flow); await ops.start(db, c, x); done(r); } catch (e) { failed = true; console.error(`${r}: ${(e as Error).message}`); }
        await flush(db); // the next task's setup is slow
      }
      if (failed) process.exitCode = 1;
      return;
    }
    case 'wait': {
      const flow = need(args[0], 'FLOW');
      tasks(db, flow);
      quiet.coordinatorIsHere(db, flow);
      console.log(await ops.wait(db, flow, Number(o.since ?? 0), Number(o.minutes ?? 30)));
      turnOver = flow;
      return;
    }
    case 'message': ops.message(db, c, t(), need(args.slice(1).join(' '), 'TEXT')); return;
    case 'resume': {
      const x = t();
      if (x.status !== 'running' || !x.session_id) throw new Error(`${args[0]} has no running session`);
      if (ops.tabAlive(x)) throw new Error('its tab is still open');
      ops.launch(db, c, x, 'Your tab was closed. Check git status and the spec, then continue where you left off.');
      return;
    }
    case 'brief': return console.log(ops.brief(c, t()));
    case 'spec': return console.log(ops.spec(t()));
    case 'feedback': return console.log(ops.feedback(t()));
    case 'report': ops.report(db, t(), body()); return done(args[0]);
    case 'block': {
      const why = need(args.slice(1).join(' '), 'REASON');
      move(db, t(), 'blocked', why);
      emitTask('task.blocked', t(), why);
      return done(args[0]);
    }
    case 'lock': {
      if (!rest.length) throw new Error('missing -- COMMAND');
      process.exitCode = await withLock(db, need(args[0], 'NAME'), () => spawnSync(rest[0], rest.slice(1), { stdio: 'inherit' }).status ?? 1);
      return;
    }
    case 'gate': {
      const passed = await ops.gate(db, c, t());
      await flush(db); // the check is slow
      const x = t();
      console.log(`${args[0]}: ${x.status} (${taskDir(x.flow, x.id)}/gate.log)`);
      if (!passed) { process.exitCode = 1; return; }
      if (o['no-check']) return;
      // The checks passed whatever the checker does: its failure is reported, not the gate's.
      try { console.log(ops.check(db, c, x)); } catch (e) {
        console.log(`check failed: ${(e as Error).message}\nrun "check ${args[0]}" again`);
      }
      return;
    }
    case 'submit': {
      const level = need(o.complexity, '--complexity') as Level;
      if (!LEVELS.includes(level)) throw new Error(`complexity is ${LEVELS.join(', ')}`);
      return console.log(ops.submit(db, c, t(), level, body(), o['behavior-unchanged']));
    }
    case 'review': return console.log(ops.openReview(db, c, t()));
    case 'accept': ops.accept(db, t(), need(o.quote, '--quote')); return done(args[0]);
    case 'changes': {
      const hint = ops.changes(db, c, t(), body());
      done(args[0]);
      if (hint) console.log(hint);
      return;
    }
    case 'takeover': ops.takeover(db, t()); return done(args[0]);
    case 'drop': return console.log(ops.drop(db, t(), need(o.quote, '--quote')));
    case 'ai-review': {
      const found = await ops.aiReview(db, c, t());
      found.forEach((f, i) => console.log(`#${i + 1} [${f.severity}] ${f.file}${f.line ? `:${f.line}` : ''} ${f.summary}\n   ${f.scenario}`));
      return done(args[0]);
    }
    case 'triage': ops.triage(db, t(), Number(args[1]), args[2], need(o.reason, '--reason')); return;
    case 'approve': ops.approve(db, t()); return done(args[0]);
    case 'integrate': return console.log(await ops.integrate(db, c, t(), body()));
    case 'verify': return console.log(ops.verify(db, c, t(), need(args[1], 'pass or fail'), args.slice(2).join(' ').trim()));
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
    case 'cancel': {
      const quote = need(o.quote, '--quote');
      move(db, t(), 'cancelled', quote);
      emitTask('task.cancelled', t(), quote);
      return done(args[0]);
    }
    case 'cleanup': return ops.cleanup(db, c, t());
    case 'ui': return o.detach ? detachUi(argv.filter((a) => a !== '--detach')) : startUi(db, c, Number(o.port ?? c.port), args[0], o.open);
    default:
      if (Object.hasOwn(c.reviewCommands ?? {}, cmd)) return console.log(ops.reviewCommand(db, c, cmd, args[0] ? t() : ops.taskHere(db), o.force));
      throw new Error(`unknown command "${cmd}"\n\n${HELP}`);
  }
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
    const p = ops.presetOf(db, c, flow);
    console.log(`\n${styleText('bold', flow)}  preset ${p.name}: implementer ${implementerOf(p)}, reviewer ${p.reviewer.model}`);
    for (const x of tasks(db, flow)) {
      const flags = [x.ready && 'READY', x.stale && 'STALE CONTRACT', x.sensitive && 'sensitive'].filter(Boolean).join(' ');
      console.log(`  ${x.id.padEnd(14)} ${styleText(color(x), x.status.padEnd(12))} ${x.repo.padEnd(7)} ${`${x.category}/${x.actual_complexity ?? x.complexity}`.padEnd(19)} ${c.models ? `${nameOf(c, x.harness, x.model) ?? (x.model ? x.model.replace(/^.*\//, '') : '-')}`.padEnd(8) : ''}${x.title}${x.deps.length ? `  ← ${x.deps.join(', ')}` : ''} ${flags}`);
    }
    const notes = ops.notes(flow);
    const waiting = quiet.needs(db, flow).filter((n) => n.key !== quiet.FINISHED);
    if (waiting.length) console.log(`  waiting on you: ${waiting.map((n) => n.text).join('; ')}`);
    if (notes) console.log(`  notes:\n${notes.replace(/^/gm, '    ')}`);
  }
}

const implementerOf = (p: Preset) => (p.implementer === 'route' ? 'by task' : `${p.implementer.harness} ${p.implementer.model}`);

/** Starts the UI in a process of its own and returns once it says where it is, or why it couldn't start. */
async function detachUi(args: string[]): Promise<void> {
  mkdirSync(stateDir(), { recursive: true });
  const log = join(stateDir(), 'ui.log');
  const child = spawn(process.execPath, [...process.execArgv, process.argv[1], ...args], { detached: true, stdio: ['ignore', openSync(log, 'w'), openSync(log, 'a')] });
  let exit: number | null = null;
  child.on('exit', (code) => { exit = code ?? 1; });
  child.unref();
  for (let i = 0; i < 150; i++) {
    await new Promise((r) => setTimeout(r, 100));
    const out = readFileSync(log, 'utf8');
    const line = out.match(/^taskflow UI .*$/m)?.[0];
    if (line) return console.log(line);
    if (exit !== null) throw new Error(out.trim().replace(/^error: /, '') || `the UI exited with ${exit}`);
  }
  throw new Error(`the UI said nothing for 15s; see ${log}`);
}

main().catch((e) => { console.error(`error: ${(e as Error).message}`); process.exitCode = 1; });
