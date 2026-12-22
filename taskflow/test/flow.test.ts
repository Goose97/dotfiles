import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { type Config, validate } from '../src/config.ts';
import { defaults } from '../src/defaults.ts';
import { merge } from '../src/load.ts';
import { commits } from '../src/ops.ts';

// Real git and the real CLI; only Rex and pi are stand-ins.
const CLI = join(import.meta.dirname, '../bin/taskflow');
const MINE = join(import.meta.dirname, '../config/config.ts');
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'taskflow-test-'));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const script = (name: string, body: string) => { writeFileSync(join(bin, name), `#!/bin/bash\n${body}`); chmodSync(join(bin, name), 0o755); };
  script('rex', `echo "$@" >> ${root}/rex.log\n[ "$1 $2" = "window new" ] && rm -f ${root}/closed-block:aa-11 ${root}/closed-w && echo '{"block_ids":["block:aa-11"]}'
[ "$1 $2" = "block close" ] && touch ${root}/closed-$3
[ "$1" = capture ] && { for n in $(seq 100); do echo "line $n"; done; echo; echo "Do you trust this folder?"; echo; }
[ "$1" = new ] && echo '{"session_id":"new-s","initial_windows":[{"window_id":"shell-w"}]}'
[ "$1 $2" = "session inspect" ] && echo '{"active_window_id":"cw"}'
[ "$1 $2" = "window move" ] && [ -e ${root}/no-move ] && exit 1
[ "$1 $2" = "window close" ] && touch ${root}/closed-$3
[ "$1 $2" = "window inspect" ] && { [ -e ${root}/closed-$3 ] && exit 1; echo '{}'; }
[ "$1 $2" = "client ls" ] && echo '{"clients":[{"client_id":"client:app","info":{"kind":"app"},"connection_state":"connected"},{"client_id":"client:cli","connection_state":"connected"}]}'
[ "$1 $2 $3" = "block inspect block:co" ] && { echo '{"session_id":"s","block":{"window_id":"cw"}}'; exit 0; }
[ "$1 $2" = "block inspect" ] && { [ -e ${root}/closed-$3 ] && exit 1; echo '{"session_id":"s","block":{"window_id":"w"}}'; }
[ "$5" = session.new_split ] && rm -f ${root}/closed-block:bb-22 && echo '{"block_ids":["block:bb-22"]}'
[ "$5" = session.new_layer ] && rm -f ${root}/closed-block:cc-33 && echo '{"block_ids":["block:cc-33"],"layer_id":"l"}'
exit 0\n`);
  script('mise', `echo '{"FROM_MISE":"yes"}'\n`);
  script('pi', `ls -a > ${root}/pi-saw.txt; cat ${root}/review.json\n`);
  script('claude', `echo "$@" > ${root}/claude-args.txt; cat > ${root}/claude-stdin.txt; ls -a > ${root}/claude-saw.txt; cat ${root}/review.json\n`);
  const sh = (cwd: string, cmd: string, env = process.env) => {
    const r = spawnSync('bash', ['-c', cmd], { cwd, env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  for (const repo of ['api', 'client']) {
    mkdirSync(join(root, repo));
    sh(join(root, repo), 'git init -q -b main && git config user.email t@example.com && git config user.name T && printf ".env\\nsdk/\\nopenapi.yaml\\n" > .gitignore && echo v0 > contract && echo base > file && echo SECRET > .env && git add . && git commit -qm init');
  }
  const config = {
    worktreeRoot: join(root, 'wt'), reviewer: { timeoutMinutes: 1 }, maxReviewRounds: 2, port: 0, defaultPreset: 'claude',
    presets: {
      claude: { coordinator: 'claude', implementer: { harness: 'claude', model: 'opus' }, reviewer: { harness: 'pi', model: 'm' }, checker: { harness: 'claude', model: 'ck' } },
      pi: { coordinator: 'pi', implementer: { harness: 'pi', model: 'pm' }, reviewer: { harness: 'claude', model: 'cm' }, checker: { harness: 'claude', model: 'ck' } },
    },
    repos: {
      api: { path: join(root, 'api'), base: 'main', link: ['.env'], gate: ['[ "$FROM_MISE" = yes ]', '! grep -q BAD file'], testLock: 'db', contract: { command: 'cp contract openapi.yaml', files: { 'index.yaml': 'openapi.yaml' } } },
      client: { path: join(root, 'client'), base: 'main', link: ['.env'], applyContract: { command: 'mkdir -p sdk && curl -s -k https://localhost:6001/api/v2/openapi/index.yaml -o sdk/spec' } },
    },
  };
  // The hooks are my own (config/config.ts), and the client's SDK comes through the recipe's stand-in for curl.
  const configure = (c: object, hooks = "(({ use, actions, reviewCommands }) => ({ use, actions, reviewCommands }))(mine(tf))") => writeFileSync(join(root, 'config.mjs'), `import mine from ${JSON.stringify(MINE)};
export default async (tf) => {
  const c = ${JSON.stringify(c)};
  c.repos.client.applyContract.env = tf.recipes.pancakeClient({ path: '' }).applyContract.env;
  return { ...c, ...(${hooks}) };
};`);
  configure(config);
  // Whatever harness and pane run the tests must not pick the preset or be the coordinator.
  const { CLAUDECODE: _c, PI_CODING_AGENT: _p, REX_BLOCK: _b, ...outer } = process.env;
  const env: NodeJS.ProcessEnv = { ...outer, PATH: `${bin}${delimiter}${process.env.PATH}`, TASKFLOW_CONFIG: join(root, 'config.mjs'), TASKFLOW_STATE: join(root, 'state'),
    TASKFLOW_CLAUDE_LOGS: join(root, 'claude-logs'), TASKFLOW_PI_LOGS: join(root, 'pi-logs'), REX_SESSION: 's' };
  const cli = (args: string[], input = '', extra: NodeJS.ProcessEnv = {}) => spawnSync(CLI, args, { env: { ...env, ...extra }, input, encoding: 'utf8' });
  const ok = (args: string[], input?: string, extra?: NodeJS.ProcessEnv) => { const r = cli(args, input, extra); assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`); return r.stdout; };
  const fails = (args: string[], why: RegExp, input?: string) => { const r = cli(args, input); assert.notEqual(r.status, 0, args.join(' ')); assert.match(r.stderr, why); };
  const status = (id: string) => JSON.parse(ok(['show', `f/${id}`, '--json']));
  const plan = (tasks: object[]) => {
    writeFileSync(join(root, 'plan.json'), JSON.stringify({ flow: 'f', title: 'F', tasks: tasks.map((t) => ({ title: 'T', goal: 'g', scope: { in: ['s'], out: [] }, done_when: ['d'], complexity: 'low', ...t })) }));
    return ['plan', 'import', join(root, 'plan.json')];
  };
  const wt = (repo: string, id: string) => join(root, 'wt', repo, `f--${id}`);
  const review = (findings: object[]) => writeFileSync(join(root, 'review.json'), JSON.stringify({ verdict: findings.length ? 'changes' : 'pass', findings }));
  const work = (repo: string, id: string, cmd: string) => { sh(wt(repo, id), `${cmd} && git add . && git commit -qm wip`); ok(['report', `f/${id}`, '--file', '-'], 'done'); };
  const land = (id: string) => {
    ok(['gate', `f/${id}`]); ok(['submit', `f/${id}`, '--complexity', 'low', '--file', '-'], 'sum');
    ok(['accept', `f/${id}`, '--quote', 'ok']); review([]); ok(['ai-review', `f/${id}`]); ok(['integrate', `f/${id}`, '--file', '-'], `feat: ${id}`);
  };
  return { root, env, config: config as unknown as Config, configure, sh, ok, fails, status, plan, wt, review, work, land };
}
const FINDING = { severity: 'high', file: 'file', line: 1, summary: 's', scenario: 'x' };

test('a contract unblocks the client, and a changed contract makes it stale', () => {
  const f = setup();
  f.ok(f.plan([{ id: 'C1', repo: 'api', category: 'contract' }, { id: 'A1', repo: 'api', category: 'logic', deps: ['C1'] }, { id: 'B1', repo: 'client', category: 'logic', deps: ['C1'] }]));
  f.fails(['start', 'f/C1'], /isn't ready/);
  f.ok(['plan', 'approve', 'f', '--quote', 'go']);
  f.fails(['start', 'f/B1'], /isn't ready/);
  f.ok(['start', 'f/C1']);
  f.work('api', 'C1', 'echo v1 > contract');
  f.land('C1');
  f.ok(['start', 'f/A1', 'f/B1']);
  assert.equal(readFileSync(join(f.wt('client', 'B1'), 'sdk/spec'), 'utf8'), 'v1\n');

  f.ok(f.plan([{ id: 'C2', repo: 'api', category: 'contract', deps: ['C1'] }]));
  f.ok(['plan', 'approve', 'f', '--quote', 'go']);
  f.ok(['start', 'f/C2']);
  f.work('api', 'C2', 'echo v2 > contract');
  f.land('C2');
  f.work('client', 'B1', 'echo b > b');
  f.ok(['gate', 'f/B1']); f.ok(['submit', 'f/B1', '--complexity', 'low', '--file', '-'], 's'); f.ok(['accept', 'f/B1', '--quote', 'ok']);
  f.review([]); f.ok(['ai-review', 'f/B1']);
  f.fails(['integrate', 'f/B1', '--file', '-'], /contract changed/, 'm');
  f.ok(['contract', 'apply', 'f/B1']);
  assert.equal(f.status('B1').status, 'running');
  assert.equal(f.status('B1').stale, false);
  assert.equal(readFileSync(join(f.wt('client', 'B1'), 'sdk/spec'), 'utf8'), 'v2\n');

  // A1 started before C2 landed, so it is rebased onto it and stays a single commit.
  f.ok(['contract', 'apply', 'f/A1']);
  f.work('api', 'A1', 'echo one > a && git add . && git commit -qm one && echo two > a');
  f.land('A1');
  assert.equal(f.sh(join(f.root, 'api'), 'git log --format=%s feat/f'), 'feat: A1\nfeat: C2\nfeat: C1\ninit');
  const landed = commits(f.config, 'f');
  assert.deepEqual(landed.map((c) => `${c.repo} ${c.subject} +${c.added} -${c.removed}`), ['api feat: A1 +1 -0', 'api feat: C2 +1 -1', 'api feat: C1 +1 -1']);
  assert.equal(landed[0].sha, f.status('A1').merged_sha);
  assert.equal(f.sh(join(f.root, 'api'), 'git show feat/f:a feat/f:contract'), 'two\nv2');
  assert.equal(existsSync(f.wt('api', 'A1')), false);
  assert.equal(f.sh(join(f.root, 'api'), 'git branch --list "taskflow/*"'), '');
  assert.equal(f.sh(join(f.root, 'api'), 'cat .env && git branch --show-current'), 'SECRET\nmain');
});

test('the human verifies the integration task, and wait reports it', () => {
  const f = setup();
  f.ok(f.plan([{ id: 'A1', repo: 'api', category: 'logic' }, { id: 'I1', repo: 'client', category: 'integration', deps: ['A1'] }]));
  f.ok(['plan', 'approve', 'f', '--quote', 'go']);
  f.fails(['verify', 'f/I1', 'pass'], /isn't ready/);
  f.fails(['verify', 'f/A1', 'pass'], /for integration tasks/);
  f.ok(['start', 'f/A1']);
  f.work('api', 'A1', 'echo a > a');
  f.land('A1');
  f.fails(['start', 'f/I1'], /for the human/);
  const since = f.ok(['wait', 'f', '--minutes', '0']).match(/--since (\d+)/)![1];

  f.fails(['verify', 'f/I1', 'fail'], /what broke/);
  f.ok(['verify', 'f/I1', 'fail', 'the list', 'is empty']);
  assert.equal(f.status('I1').status, 'planned');
  const failed = f.ok(['wait', 'f', '--since', since, '--minutes', '0']);
  assert.match(failed, /f\/I1 integration failed: at api [0-9a-f]{10}, client none: the list is empty/);
  const next = failed.match(/--since (\d+)/)![1];
  assert.match(f.ok(['wait', 'f', '--since', next, '--minutes', '0']), /nothing yet/);

  f.ok(['verify', 'f/I1', 'pass']);
  assert.equal(f.status('I1').status, 'integrated');
  assert.match(f.ok(['wait', 'f', '--since', next, '--minutes', '0']), /f\/I1 integration passed/);
  f.fails(['verify', 'f/I1', 'pass'], /isn't ready/);
  assert.match(readFileSync(join(JSON.parse(f.ok(['show', 'f/I1', '--json'])).dir, 'decisions.md'), 'utf8'), /Integration failed[\s\S]*Integration passed/);
});

test('the feature branch has no worktree, and follows the checkout that has it', () => {
  const f = setup();
  const api = join(f.root, 'api');
  f.ok(f.plan(['A1', 'A2', 'A3'].map((id) => ({ id, repo: 'api', category: 'logic' }))));
  f.ok(['plan', 'approve', 'f', '--quote', 'go']);
  f.ok(['start', 'f/A1', 'f/A2', 'f/A3']);
  assert.equal(existsSync(join(f.root, 'wt', 'api', 'f--main')), false);

  // Checked out nowhere: only the ref moves, and the repo's own checkout is left alone.
  f.work('api', 'A1', 'echo one > a');
  f.land('A1');
  assert.equal(f.sh(api, 'git show feat/f:a && git branch --show-current && git status --porcelain'), 'one\nmain');

  // Checked out in the repo: the files follow, and an unrelated uncommitted change stays.
  f.sh(api, 'git checkout -q feat/f && echo mine >> contract');
  f.work('api', 'A2', 'echo two > b');
  f.land('A2');
  assert.equal(f.sh(api, 'cat a b && git status --porcelain'), 'one\ntwo\n M contract');
  assert.equal(f.sh(api, 'git rev-parse HEAD'), f.status('A2').merged_sha);

  // A change the commit would overwrite stops it. Nothing moves, and it lands once the change is out of the way.
  f.sh(api, 'echo clash > c');
  f.work('api', 'A3', 'echo three > c');
  f.ok(['gate', 'f/A3']); f.ok(['submit', 'f/A3', '--complexity', 'low', '--file', '-'], 's'); f.ok(['accept', 'f/A3', '--quote', 'ok']);
  f.review([]); f.ok(['ai-review', 'f/A3']);
  f.fails(['integrate', 'f/A3', '--file', '-'], /can't take the commit/, 'feat: A3');
  assert.equal(f.status('A3').status, 'approved');
  assert.equal(f.sh(api, 'git rev-parse HEAD'), f.status('A2').merged_sha);
  f.sh(api, 'rm c');
  f.ok(['integrate', 'f/A3', '--file', '-'], 'feat: A3');
  assert.equal(f.sh(api, 'cat c && git log --format=%s && git status --porcelain'), 'three\nfeat: A3\nfeat: A2\nfeat: A1\ninit\n M contract');
});

test('review gates hold', () => {
  const f = setup();
  f.ok(f.plan([{ id: 'A1', repo: 'api', category: 'logic' }]));
  f.ok(['plan', 'approve', 'f', '--quote', 'go']);
  f.ok(['start', 'f/A1']);
  f.fails(['report', 'f/A1', '--file', '-'], /no commits/, 'x');
  f.sh(f.wt('api', 'A1'), 'echo BAD > file');
  f.fails(['report', 'f/A1', '--file', '-'], /uncommitted/, 'x');
  f.work('api', 'A1', 'true');
  f.fails(['gate', 'f/A1'], /^$/);
  assert.equal(f.status('A1').status, 'gate_failed');
  f.fails(['review-map', 'f/A1'], /gate_failed, not in the inbox; --force/);
  assert.match(f.ok(['review-map', 'f/A1', '--force']), /is starting/);
  assert.equal(f.status('A1').status, 'gate_failed');
  f.ok(['changes', 'f/A1', '--file', '-'], 'fix it');
  assert.match(readFileSync(join(f.root, 'rex.log'), 'utf8'), /block close block:cc-33/);
  assert.equal(f.ok(['feedback', 'f/A1']).trim(), 'fix it');
  assert.match(f.ok(['brief', 'f/A1']), /You implement one task[\s\S]*# A1: T/);
  assert.doesNotMatch(readFileSync(join(f.root, 'rex.log'), 'utf8'), /add-dir/);
  f.work('api', 'A1', 'echo good > file');
  f.ok(['gate', 'f/A1']);
  f.fails(['submit', 'f/A1', '--complexity', 'low', '--behavior-unchanged', 'x', '--file', '-'], /needs human review/, 's');
  f.fails(['accept', 'f/A1', '--quote', 'ok'], /not in the inbox/);
  assert.match(f.ok(['submit', 'f/A1', '--complexity', 'medium', '--file', '-'], 's'), /medium \(planned: low\)[\s\S]*walkthrough/);
  f.fails(['accept', 'f/A1'], /--quote/);

  // A commit slipped in after submission can't be accepted unseen.
  const head = f.sh(f.wt('api', 'A1'), 'git rev-parse HEAD');
  f.sh(f.wt('api', 'A1'), 'git commit -q --allow-empty -m sneaky');
  f.fails(['accept', 'f/A1', '--quote', 'ok'], /moved/);
  f.sh(f.wt('api', 'A1'), `git reset -q --hard ${head}`);
  const rex = () => readFileSync(join(f.root, 'rex.log'), 'utf8');
  const opened = (method: string) => [...rex().matchAll(new RegExp(`session.${method} (.*)`, 'g'))].map((m) => JSON.parse(m[1]));
  const range = () => opened('new_split').at(-1).layout.block.options.command.at(-1).replace('+PrReview ', '');
  const changed = () => f.sh(f.wt('api', 'A1'), `git diff ${range()}`);
  // The whole task, however many commits it took.
  assert.equal(opened('new_split').length, 1);
  assert.deepEqual([opened('new_split')[0].anchor_id, opened('new_split')[0].side], ['block:aa-11', 'before']);
  assert.equal(opened('new_split')[0].ratio, 2 / 3);
  assert.match(changed(), /-base\n\+good/);
  // review-map waits until the human asks for it, and finds the task from its worktree.
  assert.equal(opened('new_layer').length, 1); // the forced one above
  f.fails(['review-map'], /not in a task worktree/);
  assert.match(f.sh(f.wt('api', 'A1'), `${CLI} review-map`, f.env), /is starting/);
  assert.match(f.ok(['review-map', 'f/A1']), /already open/);
  assert.equal(opened('new_layer')[0].layout.block.label, 'review');
  assert.equal(opened('new_layer')[0].window_id, 'w');
  assert.match(rex(), /set_layer_state .*"layer_id":"l","state":"minimized"/);
  f.ok(['review', 'f/A1']);
  assert.equal(opened('new_split').length + opened('new_layer').length, 3);
  f.ok(['accept', 'f/A1', '--quote', 'ok']);
  assert.match(rex(), /block close block:cc-33 -s block:cc-33\n[\s\S]*block close block:bb-22 -s block:bb-22\n[\s\S]*window close w -s s\n/);
  assert.equal(f.status('A1').tab, null);
  assert.ok(existsSync(f.wt('api', 'A1')));

  writeFileSync(join(f.root, 'review.json'), 'looks good to me');
  f.fails(['ai-review', 'f/A1'], /no JSON/);
  assert.equal(f.status('A1').status, 'ai_review');
  f.review([FINDING]);
  f.ok(['ai-review', 'f/A1']);
  const saw = readFileSync(join(f.root, 'pi-saw.txt'), 'utf8');
  assert.ok(saw.includes('.taskflow-review') && !/^\.env$/m.test(saw));
  f.fails(['approve', 'f/A1'], /#1 open/);
  f.ok(['triage', 'f/A1', '1', 'confirmed', '--reason', 'real']);
  f.fails(['approve', 'f/A1'], /#1 confirmed/);
  f.fails(['integrate', 'f/A1', '--file', '-'], /not approved/, 'm');
  f.ok(['changes', 'f/A1', '--file', '-'], 'fix #1');
  assert.match(rex(), /claude .*--resume/);
  f.work('api', 'A1', 'echo better > file');
  f.ok(['gate', 'f/A1']);
  f.ok(['submit', 'f/A1', '--complexity', 'low', '--behavior-unchanged', 'rename', '--file', '-'], 's');
  f.ok(['ai-review', 'f/A1']);
  f.ok(['triage', 'f/A1', '1', 'confirmed', '--reason', 'real']);
  f.ok(['changes', 'f/A1', '--file', '-'], 'again');
  f.work('api', 'A1', 'echo best > file');
  f.ok(['gate', 'f/A1']);
  f.fails(['submit', 'f/A1', '--complexity', 'low', '--behavior-unchanged', 'x', '--file', '-'], /needs human review/, 's');
  assert.match(f.ok(['submit', 'f/A1', '--complexity', 'low', '--file', '-'], 's'), /Changed since you accepted[\s\S]*Review it in the tab "A1 T"/);
  assert.match(changed(), /-good\n\+best/);
});

test('presets pick the implementer and reviewer, and a started task keeps its harness', () => {
  const f = setup();
  const rex = () => readFileSync(join(f.root, 'rex.log'), 'utf8');
  const lastTab = () => rex().split('\n').filter((l) => l.startsWith('window new')).at(-1)!;
  f.sh(join(f.root, 'api'), 'mkdir -p .claude/skills/s && echo s > .claude/skills/s/SKILL.md && git add . && git commit -qm skills');
  f.fails([...f.plan([{ id: 'A1', repo: 'api', category: 'logic' }]), '--preset', 'nope'], /unknown preset "nope" \(claude, pi\)/);

  // Run from pi, a new flow takes the preset made for pi.
  assert.match(f.ok(f.plan([{ id: 'A1', repo: 'api', category: 'logic' }]), undefined, { PI_CODING_AGENT: 'true' }), /preset pi: implementer pi pm, reviewer cm/);
  assert.match(f.ok(['presets'], undefined, { PI_CODING_AGENT: 'true' }), /^pi .*made for this harness \(pi\)/m);
  f.ok(['plan', 'approve', 'f', '--quote', 'go']);
  f.ok(['start', 'f/A1']);
  const sid = f.status('A1').session_id;
  assert.equal(lastTab(), `window new -s s A1 T -c ${f.wt('api', 'A1')} --focus=false --json -- pi --model pm --name tf-f-A1 --session-id ${sid} --no-approve --skill .claude/skills -- Implement task f/A1. Run \`taskflow brief f/A1\` for your instructions and the spec, then start.`);
  assert.deepEqual([f.status('A1').harness, f.status('A1').model], ['pi', 'pm']);

  // Switching the flow to Claude Code applies to tasks that haven't started; A1 resumes its pi session.
  assert.match(f.ok([...f.plan([{ id: 'A2', repo: 'api', category: 'logic' }]), '--preset', 'claude']), /preset claude/);
  f.ok(['plan', 'approve', 'f', '--quote', 'go']);
  writeFileSync(join(f.root, 'closed-block:aa-11'), '');
  f.ok(['resume', 'f/A1']);
  assert.match(lastTab(), new RegExp(` -- pi --model pm --name tf-f-A1 --session-id ${sid} --no-approve --skill .claude/skills -- Your tab was closed`));
  f.ok(['start', 'f/A2']);
  assert.match(lastTab(), / -- claude --model opus --name tf-f-A2 --session-id [0-9a-f-]+ -- Implement task f\/A2/);

  // The reviewer comes from the flow's current preset.
  f.work('api', 'A1', 'echo one > a');
  f.ok(['gate', 'f/A1']);
  f.ok(['review-map', 'f/A1', '--force']);
  assert.match(rex(), /"command":\[.*"pi","--no-approve","--model","m",/);
});

test('a Claude Code reviewer runs review-map and the AI review', () => {
  const f = setup();
  f.ok([...f.plan([{ id: 'A1', repo: 'api', category: 'logic' }]), '--preset', 'pi']);
  f.ok(['plan', 'approve', 'f', '--quote', 'go']);
  f.ok(['start', 'f/A1']);
  f.work('api', 'A1', 'echo one > a');
  f.ok(['gate', 'f/A1']);
  f.ok(['submit', 'f/A1', '--complexity', 'low', '--file', '-'], 's');
  f.ok(['review-map', 'f/A1']);
  const layer = [...readFileSync(join(f.root, 'rex.log'), 'utf8').matchAll(/session.new_layer (.*)/g)].map((m) => JSON.parse(m[1])).at(-1);
  const command = layer.layout.block.options.command.slice(3);
  assert.deepEqual(command.slice(0, 8), ['claude', '--model', 'cm', '--name', 'review-f-A1', '--plugin-dir', join(homedir(), 'workspace/pancake-work/pancake-work-skills/plugins/review-map'), '--']);
  assert.match(command[8], /^\/review-map:review-map --local --base [0-9a-f]{40}\./);

  f.ok(['accept', 'f/A1', '--quote', 'ok']);
  f.review([FINDING]);
  assert.match(f.ok(['ai-review', 'f/A1']), /#1 \[high\] file:1 s/);
  assert.equal(readFileSync(join(f.root, 'claude-args.txt'), 'utf8').trim(),
    '-p --model cm --no-session-persistence --strict-mcp-config --disable-slash-commands --tools Read,Grep,Glob --output-format json');
  const stdin = readFileSync(join(f.root, 'claude-stdin.txt'), 'utf8');
  assert.match(stdin, /<file path=".taskflow-review\/change.diff">\n[\s\S]*\+one[\s\S]*You are reviewing a change/);
  const saw = readFileSync(join(f.root, 'claude-saw.txt'), 'utf8');
  assert.ok(saw.includes('.taskflow-review') && !/^\.env$/m.test(saw));
  assert.equal(existsSync(join(f.root, 'pi-saw.txt')), false);
});

test('bad plans are refused', () => {
  const f = setup();
  const t = { id: 'A', repo: 'api', category: 'logic' };
  f.fails(f.plan([{ ...t, deps: ['B'] }, { ...t, id: 'B', deps: ['A'] }]), /cycle/);
  f.fails(f.plan([{ ...t, deps: ['Z'] }]), /unknown dependency/);
  f.fails(f.plan([{ ...t, category: 'mechanical', complexity: 'high' }]), /must be split/);
  f.fails(f.plan([{ ...t, id: '../x' }]), /short slug/);
  f.fails(f.plan([{ ...t, repo: 'web' }]), /unknown repo/);
  f.fails(f.plan([{ ...t, scope: 'IN: a. OUT: b.' }]), /scope must be/);
  f.fails(f.plan([{ ...t, scope: { in: ['(1) one (2) two'], out: [] } }]), /numbered list inside a sentence/);
  f.fails(f.plan([{ ...t, scope: { in: ['Send { "type": "table" }'], out: [] } }]), /JSON in prose/);
  f.fails(f.plan([{ ...t, notes: ['x'.repeat(401)] }]), /max 400/);
});

test('specs keep lists and code readable', () => {
  const f = setup();
  f.ok(f.plan([{ id: 'A', repo: 'api', category: 'logic', scope: { in: ['one', { text: 'two', items: ['two a'] }], out: ['three'] },
    sections: [{ title: 'Shape', lang: 'json', code: ['{', '  "a": 1', '}'], items: ['`a` is a number'] }], notes: ['n'] }]));
  const spec = readFileSync(join(f.root, 'state/flows/f/tasks/A/spec.md'), 'utf8');
  assert.ok(spec.includes('## In scope\n- one\n- two\n  - two a\n\n## Out of scope\n- three\n\n## Shape\n```json\n{\n  "a": 1\n}\n```\n\n- `a` is a number\n'), spec);
});

test('check reads the work for the coordinator, then only what changed, then the findings', () => {
  const f = setup();
  const answer = (x: object) => writeFileSync(join(f.root, 'review.json'), JSON.stringify(x));
  const stdin = () => readFileSync(join(f.root, 'claude-stdin.txt'), 'utf8');
  f.ok(f.plan([{ id: 'A1', repo: 'api', category: 'logic' }]));
  f.ok(['plan', 'approve', 'f', '--quote', 'go']);
  assert.match(f.ok(['note', 'f', 'Only workspace admins approve.\nNot channel admins.']), /f: noted/);
  assert.match(f.ok(['ls', 'f']), /notes:\n {4}- Only workspace admins approve\. Not channel admins\./);
  f.ok(['start', 'f/A1']);
  f.fails(['check', 'f/A1'], /check runs after the gate/);
  f.work('api', 'A1', 'echo one > a');

  // The gate runs the check once its checks pass; a checker that fails doesn't fail the gate.
  writeFileSync(join(f.root, 'review.json'), 'looks fine');
  assert.match(f.ok(['gate', 'f/A1']), /f\/A1: gate_passed .*\ncheck failed: the checker returned no JSON\nrun "check f\/A1" again/);
  answer({ verdict: 'changes', complexity: 'low', summary: '', changes: ['a:1 misses done_when'] });
  const back = f.ok(['check', 'f/A1']);
  assert.match(back, /f\/A1: changes \(read the whole task\)\n- a:1 misses done_when\nto send them: changes f\/A1 --file (\S+)/);
  assert.equal(readFileSync(back.match(/--file (\S+)/)![1], 'utf8'), '- a:1 misses done_when\n');
  assert.equal(readFileSync(join(f.root, 'claude-args.txt'), 'utf8').trim(),
    '-p --model ck --no-session-persistence --strict-mcp-config --disable-slash-commands --tools Read,Grep,Glob --output-format json');
  assert.match(stdin(), /<file path=".taskflow-review\/decisions.md">\n- Only workspace admins approve[\s\S]*<file path=".taskflow-review\/report.md">\ndone[\s\S]*You read a task's work[\s\S]*Your job this time: the work\.$/);
  assert.doesNotMatch(stdin(), /path=".taskflow-review\/since-last-check/);
  assert.ok(!/^\.env$/m.test(readFileSync(join(f.root, 'claude-saw.txt'), 'utf8')));
  assert.equal(f.status('A1').status, 'gate_passed');

  f.ok(['changes', 'f/A1', '--file', '-'], 'a:1 misses done_when');
  f.work('api', 'A1', 'echo two > a');
  answer({ verdict: 'submit', complexity: 'medium', summary: '**What changed:** a', changes: [] });
  const ready = f.ok(['gate', 'f/A1']);
  assert.match(ready, /f\/A1: submit, complexity medium \(planned low\) \(read changes since [0-9a-f]{10}\)\nsummary: (\S+)\nto submit: submit f\/A1 --complexity medium --file \1/);
  assert.match(stdin(), /<file path=".taskflow-review\/feedback.md">\na:1 misses[\s\S]*<file path=".taskflow-review\/since-last-check.diff">\n[\s\S]*-one\n\+two[\s\S]*"verdict": "changes"/);
  assert.match(f.ok(['submit', 'f/A1', '--complexity', 'medium', '--file', ready.match(/summary: (\S+)/)![1]]), /\*\*What changed:\*\* a/);

  f.ok(['note', 'f/A1', 'Empty lists are fine here.']);
  f.ok(['accept', 'f/A1', '--quote', 'ok']);
  f.review([FINDING, { ...FINDING, summary: 't' }]);
  f.ok(['ai-review', 'f/A1']);
  answer({ findings: [{ n: 1, status: 'confirmed', reason: 'empty a breaks' }] });
  f.fails(['check', 'f/A1'], /left out finding #2/);
  answer({ findings: [{ n: 1, status: 'confirmed', reason: 'empty a breaks' }, { n: 2, status: 'rejected', reason: 'decided' }] });
  assert.equal(f.ok(['check', 'f/A1']).trim(), '#1 confirmed: empty a breaks\n   (s)\n#2 rejected: decided\n   (t)');
  assert.match(stdin(), /Noted: Empty lists are fine here\.[\s\S]*"summary": "t"[\s\S]*Your job this time: the findings\.$/);

  const shown = f.ok(['show', 'f/A1']);
  assert.match(shown, /^f\/A1 {2}triage {2}api logic\/medium {2}T\n/);
  assert.match(shown, /checked [0-9a-f]{10} accepted [0-9a-f]{10}/);
  assert.match(shown, /#2 open \[high\] file:1 t/);
});

test('drop goes back to the accepted commit and its triage, with no implementer round', () => {
  const f = setup();
  f.ok(f.plan([{ id: 'A1', repo: 'api', category: 'logic' }]));
  f.ok(['plan', 'approve', 'f', '--quote', 'go']);
  f.ok(['start', 'f/A1']);
  f.work('api', 'A1', 'echo one > a');
  f.ok(['gate', 'f/A1', '--no-check']);
  f.fails(['drop', 'f/A1', '--quote', 'x'], /never accepted/);
  f.ok(['submit', 'f/A1', '--complexity', 'low', '--file', '-'], 's');
  f.ok(['accept', 'f/A1', '--quote', 'ok']);
  const accepted = f.status('A1').accepted_sha;
  f.review([FINDING, { ...FINDING, summary: 'retry' }]);
  f.ok(['ai-review', 'f/A1']);
  f.ok(['triage', 'f/A1', '1', 'confirmed', '--reason', 'real']);
  f.ok(['triage', 'f/A1', '2', 'rejected', '--reason', 'decided']);
  f.ok(['changes', 'f/A1', '--file', '-'], 'fix #1');
  f.work('api', 'A1', 'echo two > a');
  f.sh(f.wt('api', 'A1'), 'echo wip > b');
  f.fails(['drop', 'f/A1'], /--quote/);
  f.fails(['drop', 'f/A1', '--quote', 'overkill'], /uncommitted changes/);
  f.sh(f.wt('api', 'A1'), 'rm b');

  assert.match(f.ok(['drop', 'f/A1', '--quote', 'overkill']), new RegExp(`back at ${accepted.slice(0, 10)}, in round 1 triage; triage again with the user's words:\\n#1 confirmed \\[high\\] s$`, 'm'));
  assert.equal(f.sh(f.wt('api', 'A1'), 'git rev-parse HEAD && cat a'), `${accepted}\none`);
  assert.deepEqual([f.status('A1').status, f.status('A1').head_sha, f.status('A1').round], ['triage', accepted, 1]);
  assert.match(readFileSync(join(f.status('A1').dir, 'decisions.md'), 'utf8'), /Dropped the work after [0-9a-f]{10} \([0-9a-f]{10}\): overkill/);
  f.fails(['drop', 'f/A1', '--quote', 'again'], /triage; drop is for work after an acceptance/);
  f.ok(['triage', 'f/A1', '1', 'rejected', '--reason', 'User: "overkill"']);
  f.ok(['approve', 'f/A1']);
  f.ok(['integrate', 'f/A1', '--file', '-'], 'feat: a');
  assert.equal(f.sh(join(f.root, 'api'), 'git show feat/f:a'), 'one');
});

test('a contract task integrates without a snapshot in a repo that exports no contract', () => {
  const f = setup();
  f.ok(f.plan([{ id: 'C1', repo: 'client', category: 'contract' }, { id: 'B1', repo: 'client', category: 'logic', deps: ['C1'] }]));
  f.ok(['plan', 'approve', 'f', '--quote', 'go']);
  f.ok(['start', 'f/C1']);
  f.work('client', 'C1', 'echo one > a');
  f.land('C1');
  assert.equal(f.status('C1').status, 'integrated');
  f.ok(['start', 'f/B1']);
  assert.equal(f.status('B1').stale, false);
  assert.equal(f.sh(join(f.root, 'client'), 'git show feat/f:a'), 'one');
});

test('tabs are muted except while they wait on the user', () => {
  const f = setup();
  const co = { REX_BLOCK: 'block:co' }; // the coordinator's pane; its tab is cw, an implementer's is w
  const mutes = (window: string) => [...(existsSync(join(f.root, 'rex.log')) ? readFileSync(join(f.root, 'rex.log'), 'utf8') : '').matchAll(new RegExp(`^-C client:app do client.tab.mute window_id=${window} muted=(\\w+)$`, 'gm'))].map((m) => m[1]).join(' ');
  f.ok(f.plan([{ id: 'A1', repo: 'api', category: 'logic' }]), '', co);
  assert.match(f.ok(['ls', 'f']), /waiting on you: approve the plan/);
  assert.equal(mutes('cw'), '', 'the plan waits for approval');
  f.ok(['plan', 'approve', 'f', '--quote', 'go'], '', co);
  assert.equal(mutes('cw'), 'true');
  f.ok(['start', 'f/A1'], '', co);
  assert.equal(mutes('w'), 'true', 'the implementer reports to the coordinator, not the user');
  f.work('api', 'A1', 'echo x >> file'); // run by the implementer, in its own pane
  f.ok(['gate', 'f/A1', '--no-check'], '', co);
  assert.equal(mutes('cw'), 'true');
  f.ok(['submit', 'f/A1', '--complexity', 'low', '--file', '-'], 'sum', co);
  assert.equal(mutes('cw'), 'true false', 'a review waits: this turn end is for the user');
  assert.equal(mutes('w'), 'true false', 'and they review in the implementer tab');
  assert.match(f.ok(['ls', 'f']), /waiting on you: review A1/);

  // The next turn starts when wait returns. The review still waits, but the user was told at the last turn end.
  f.ok(['wait', 'f', '--minutes=-1'], '', co);
  assert.equal(mutes('cw'), 'true false true');
  f.ok(['changes', 'f/A1', '--file', '-'], 'more', co);
  assert.equal(mutes('w'), 'true false true');
  f.work('api', 'A1', 'echo y >> file');
  f.ok(['gate', 'f/A1', '--no-check'], '', co);
  f.ok(['submit', 'f/A1', '--complexity', 'low', '--file', '-'], 'sum', co);
  assert.equal(mutes('cw'), 'true false true false', 'the same task back in the inbox is news again');
  f.ok(['accept', 'f/A1', '--quote', 'ok'], '', co);
  assert.equal(mutes('cw'), 'true false true false true');

  f.review([FINDING]);
  f.ok(['ai-review', 'f/A1'], '', co);
  f.ok(['triage', 'f/A1', '1', 'escalated', '--reason', 'design'], '', co);
  assert.equal(mutes('cw'), 'true false true false true false');
  assert.match(f.ok(['ls', 'f']), /waiting on you: decide finding #1 on A1/);
  f.ok(['triage', 'f/A1', '1', 'rejected', '--reason', 'they said no'], '', co);
  assert.equal(mutes('cw'), 'true false true false true false true');

  // Something no state shows. An implementer's command doesn't settle it; the coordinator acting on the answer does.
  assert.match(f.ok(['needs-user', 'f', 'A1 is at a permission prompt'], '', co), /waiting on the user/);
  assert.equal(mutes('cw'), 'true false true false true false true false');
  f.ok(['note', 'f', 'not from the coordinator'], '', { REX_BLOCK: 'block:aa-11' });
  assert.match(f.ok(['ls', 'f']), /waiting on you: A1 is at a permission prompt/);
  f.ok(['note', 'f', 'they answered it'], '', co);
  assert.equal(mutes('cw'), 'true false true false true false true false true');
  assert.doesNotMatch(f.ok(['ls', 'f']), /waiting on you/);

  f.ok(['approve', 'f/A1'], '', co);
  f.ok(['integrate', 'f/A1', '--file', '-'], 'feat: a', co);
  assert.equal(mutes('cw'), 'true false true false true false true false true false', 'the flow is finished');

  // With quietTabs off, nothing is muted.
  const g = setup();
  g.configure(g.config, '{ use: [tf.kits.rex({ quietTabs: false })] }');
  g.ok(g.plan([{ id: 'A1', repo: 'api', category: 'logic' }]), '', co);
  g.ok(['plan', 'approve', 'f', '--quote', 'go'], '', co);
  g.ok(['start', 'f/A1'], '', co);
  assert.doesNotMatch(readFileSync(join(g.root, 'rex.log'), 'utf8'), /tab\.mute/);
});

test("a new flow gets its own Rex session, with the coordinator's tab in it", () => {
  const f = setup();
  const co = { REX_BLOCK: 'block:co' };
  const rex = () => readFileSync(join(f.root, 'rex.log'), 'utf8');
  const plan = f.plan([{ id: 'A1', repo: 'api', category: 'logic' }]);
  f.ok(plan, '', co);
  assert.match(rex(), /^new f --json\n[\s\S]*^window move cw -s s --to new-s --focus\n[\s\S]*^window rename cw coordinator -s new-s\n[\s\S]*^window close shell-w -s new-s\n[\s\S]*session\.select session_id=new-s window_id=cw$/m);
  f.ok(plan, '', co);
  assert.equal(rex().match(/^new /gm)?.length, 1, 'importing more tasks keeps the session');

  // If the tab can't move, no empty session is left behind and the plan is imported all the same.
  const g = setup();
  writeFileSync(join(g.root, 'no-move'), '');
  g.ok(g.plan([{ id: 'A1', repo: 'api', category: 'logic' }]), '', co);
  const log = readFileSync(join(g.root, 'rex.log'), 'utf8');
  assert.match(log, /^kill new-s$/m);
  assert.doesNotMatch(log, /window rename/);
  assert.equal(g.status('A1').status, 'draft');
});

test('tasks are routed by tier, and a task can move to another model', () => {
  const f = setup();
  const config = { ...f.config, models: { small: { harness: 'claude', model: 's1' }, tiny: { harness: 'pi', model: 'g/t1' }, big: { harness: 'claude', model: 'b1' } },
    routing: { tiers: { low: ['small', 'tiny'], medium: ['small'], high: ['big'] }, alwaysHigh: ['contract'], escalate: { to: 'big', after: 1 } } } as any;
  config.presets.claude.implementer = 'route';
  f.configure(config);
  const model = (id: string) => f.status(id).model;
  f.ok(f.plan([
    { id: 'A1', repo: 'api', category: 'logic' }, { id: 'A2', repo: 'api', category: 'logic' }, { id: 'A3', repo: 'api', category: 'ui' },
    { id: 'S1', repo: 'api', category: 'logic', sensitive: true }, { id: 'C1', repo: 'api', category: 'contract' },
    { id: 'N1', repo: 'api', category: 'logic', implementer: 'big' }, { id: 'I1', repo: 'api', category: 'integration' },
  ]));
  assert.deepEqual(['A1', 'A2', 'A3', 'S1', 'C1', 'N1', 'I1'].map(model), ['s1', 'g/t1', 's1', 'b1', 'b1', 'b1', null]);
  f.fails(f.plan([{ id: 'A4', repo: 'api', category: 'logic', implementer: 'nope' }]), /unknown model "nope"/);
  // A model given by name doesn't count towards the balance: big got N1 that way.
  assert.match(f.ok(['assign', 'f/A2', 'small']), /f\/A2: small/);
  f.ok(f.plan([{ id: 'A5', repo: 'api', category: 'logic' }]));
  assert.equal(model('A5'), 'g/t1', 'logic has one routed task with small and none with tiny');

  f.ok(['plan', 'approve', 'f', '--quote', 'go']);
  f.ok(['start', 'f/A1']);
  const old = f.status('A1').session_id;
  f.fails(['assign', 'f/A1', 'big'], /is running/);
  f.work('api', 'A1', 'echo x >> file');
  assert.doesNotMatch(f.ok(['changes', 'f/A1', '--file', '-'], 'again'), /assign/);
  f.work('api', 'A1', 'echo y >> file');
  assert.match(f.ok(['changes', 'f/A1', '--file', '-'], 'again'), /come back 2 times with s1.*"assign f\/A1 big"/);
  f.work('api', 'A1', 'echo z >> file');
  f.ok(['assign', 'f/A1', 'big']);
  f.ok(['changes', 'f/A1', '--file', '-'], 'again');
  assert.notEqual(f.status('A1').session_id, old);
  assert.match(readFileSync(join(f.root, 'rex.log'), 'utf8'), /claude --model b1 .*--session-id .*You take over task f\/A1.*taskflow brief f\/A1.*taskflow feedback f\/A1/);
});

test('stats count what each harness logged, and credit the model that started the task', () => {
  const f = setup();
  const config = { ...f.config, prices: { m1: { input: 1, output: 10, cacheRead: 0.1, cacheWrite1h: 2, over: { tokens: 1000, input: 100, output: 100, cacheRead: 100 } }, p1: { input: 1, output: 1, cacheRead: 0 } } } as any;
  config.presets.claude.implementer.model = 'm1';
  config.presets.pi.implementer.model = 'antigravity/p1';
  config.presets.pi.reviewer = config.presets.claude.reviewer;
  f.configure(config);
  const log = (dir: string, name: string, lines: object[]) => { mkdirSync(join(f.root, dir, 'wt'), { recursive: true }); writeFileSync(join(f.root, dir, 'a-file'), ''); writeFileSync(join(f.root, dir, 'wt', name), lines.map((l) => JSON.stringify(l)).join('\n') + '\n{"cut'); };
  const at = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString();
  const run = (id: string, preset: string) => { f.ok([...f.plan([{ id, repo: 'api', category: 'logic' }]), '--preset', preset]); f.ok(['plan', 'approve', 'f', '--quote', 'go']); f.ok(['start', `f/${id}`]); };
  const stats = (id: string) => JSON.parse(f.ok(['stats', 'f', '--json'])).find((s: any) => s.task === `f/${id}`);

  run('A1', 'claude');
  const says = (id: string, s: number, usage: object) => ({ type: 'assistant', timestamp: at(s), message: { id, model: 'm1', usage } });
  const small = { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 200, cache_creation_input_tokens: 50, cache_creation: { ephemeral_1h_input_tokens: 50 } };
  log('claude-logs', `${f.status('A1').session_id}.jsonl`, [
    { type: 'user', timestamp: at(0), message: { content: 'go' } }, says('x', 10, small), says('x', 11, small), // one message, logged twice
    { type: 'user', timestamp: at(20), message: { content: [{ type: 'tool_result' }] } }, says('y', 60, { input_tokens: 2000, output_tokens: 0 }),
  ]);
  f.work('api', 'A1', 'echo x >> file');
  f.land('A1');
  const a = stats('A1');
  assert.equal(a.model, 'm1');
  assert.deepEqual([a.turns, a.workMinutes, a.tokens, a.attempts, a.firstGate, a.lines], [2, 1, { input: 2100, output: 10, cacheRead: 200, cacheWrite: 50 }, 1, true, 1]);
  assert.equal(a.implementCost.toFixed(6), ((100 + 100 + 20 + 100 + 200_000) / 1e6).toFixed(6), 'the long prompt costs the higher rate');
  assert.equal(a.totalCost, null, 'the stand-in reviewer says nothing about its usage');

  // Antigravity puts a run's tokens on its last message; what comes before is noise, and a run cut short has none.
  run('A2', 'pi');
  const pi = (id: string, s: number, stopReason: string, input: number, output: number) => ({ type: 'message', id, timestamp: at(s), message: { role: 'assistant', provider: 'antigravity', model: 'p1', stopReason, usage: { input, output, cacheRead: 0, cacheWrite: 0 } } });
  const user = (s: number) => ({ type: 'message', timestamp: at(s), message: { role: 'user' } });
  log('pi-logs', `x_${f.status('A2').session_id}.jsonl`, [user(0), pi('a', 5, 'toolUse', 999, 999), pi('b', 30, 'stop', 500, 100), user(40), pi('c', 50, 'toolUse', 999, 999)]);
  f.work('api', 'A2', 'echo y >> file');
  f.land('A2');
  const b = stats('A2');
  assert.deepEqual([b.model, b.turns, b.tokens.input, b.tokens.output, b.implementCost, b.costPartial], ['p1', 3, 500, 100, 600 / 1e6, true]);
  assert.match(f.ok(['stats', '--by', 'complexity']), /^low +p1 +1 .*\$0\.00\+/m);
  f.fails(['stats', '--by', 'color'], /--by is/);

  // The reviewer's own account of a headless run.
  const g = setup();
  g.ok([...g.plan([{ id: 'A1', repo: 'api', category: 'logic' }]), '--preset', 'pi']);
  g.ok(['plan', 'approve', 'f', '--quote', 'go']);
  g.ok(['start', 'f/A1']);
  g.work('api', 'A1', 'echo x >> file');
  g.ok(['gate', 'f/A1', '--no-check']); g.ok(['submit', 'f/A1', '--complexity', 'low', '--file', '-'], 'sum'); g.ok(['accept', 'f/A1', '--quote', 'ok']);
  writeFileSync(join(g.root, 'review.json'), JSON.stringify({ type: 'result', result: '{"verdict":"pass","findings":[]}', num_turns: 3, total_cost_usd: 0.25, usage: { input_tokens: 1, output_tokens: 2 }, modelUsage: { cm: {} } }));
  g.ok(['ai-review', 'f/A1']); g.ok(['integrate', 'f/A1', '--file', '-'], 'feat: a');
  assert.equal(JSON.parse(g.ok(['stats', '--json']))[0].reviewCost, 0.25);
});

/** Hooks that log to a file, with a "tab" that is open while a file exists. */
const FAKE = `import { appendFileSync, existsSync, rmSync, writeFileSync } from 'node:fs';
export default (tf) => {
  const root = import.meta.dirname;
  const log = (name, x) => appendFileSync(root + '/hooks.log', name + ' ' + JSON.stringify(x) + '\\n');
  const open = (h) => (writeFileSync(root + '/' + h, ''), h);
  const close = (h) => rmSync(root + '/' + h, { force: true });
  const kit = { name: 'fake', guide: '## Where it runs: on paper', actions: {
    'coordinator.here': () => process.env.FAKE_PANE ?? null,
    'implementer.open': ({ task, argv, forUser }) => { log('open', [argv[0], forUser]); return open('tab-' + task.id); },
    'implementer.send': ({ text }) => log('send', text),
    'implementer.alive': ({ tab }) => existsSync(root + '/' + tab),
    'implementer.peek': () => 'busy',
    'implementer.close': ({ tab }) => close(tab),
    'review.open': ({ current }) => ({ pane: current ?? open('pane-review'), where: 'on paper' }),
    'pane.alive': ({ pane }) => existsSync(root + '/' + pane),
    'pane.close': ({ pane }) => close(pane),
  } };
  const on = {
    'flow.created': (e) => log('flow.created', e),
    'user.needed': (e) => log('user.needed', e.needs),
    'flow.finished': (e) => log('flow.finished', e.flow),
    'task.sentBack': async (e) => { e.task.status = 'mine'; log('task.sentBack', e.detail); throw new Error('boom'); },
  };
  for (const n of ['started', 'reported', 'gated', 'submitted', 'accepted', 'reviewed', 'integrated', 'blocked']) on['task.' + n] = ({ task }) => log('task.' + n, task.status);
  const reviewCommands = { map: { help: 'draws it', run: ({ current }) => ({ pane: current ?? open('pane-map'), where: 'on the wall' }) } };
  return { use: [kit], on, reviewCommands, guide: '## From me' };
};
`;

test('hooks can run a flow without Rex, and hear what happens in it', () => {
  const f = setup();
  writeFileSync(join(f.root, 'hooks.mjs'), FAKE);
  f.configure(f.config, `(await import(${JSON.stringify(join(f.root, 'hooks.mjs'))})).default(tf)`);
  const log = () => readFileSync(join(f.root, 'hooks.log'), 'utf8').trim().split('\n');
  f.ok(f.plan([{ id: 'A1', repo: 'api', category: 'logic' }]), '', { FAKE_PANE: 'me' });
  assert.deepEqual(log(), ['flow.created {"flow":"f","coordinator":"me"}', 'user.needed ["approve the plan"]']);
  f.ok(['ls', 'f']);
  assert.equal(log().length, 2, 'the same need is told once');
  f.ok(['plan', 'approve', 'f', '--quote', 'go']);
  f.ok(['start', 'f/A1']);
  assert.equal(f.status('A1').tab, 'tab-A1');
  f.work('api', 'A1', 'echo one > a');
  // A handler that fails, or changes what it was given, doesn't touch the step.
  assert.equal(f.ok(['changes', 'f/A1', '--file', '-'], 'more').trim(), 'f/A1: running');
  assert.equal(f.status('A1').status, 'running');
  f.work('api', 'A1', 'echo two > a');
  f.ok(['gate', 'f/A1', '--no-check']);
  assert.match(f.ok(['submit', 'f/A1', '--complexity', 'low', '--file', '-'], 's'), /Review it on paper\./);
  assert.match(f.ok(['map', 'f/A1']), /map is starting on the wall/);
  assert.match(f.ok(['map', 'f/A1']), /already open/);
  f.fails(['review-map', 'f/A1'], /unknown command/);
  assert.match(f.ok(['help']), /^Your own +map \[REF\] \[--force\] +draws it$/m);
  assert.ok(existsSync(join(f.root, 'pane-map')));
  f.ok(['accept', 'f/A1', '--quote', 'ok']);
  for (const p of ['tab-A1', 'pane-review', 'pane-map']) assert.equal(existsSync(join(f.root, p)), false, p);
  f.review([]); f.ok(['ai-review', 'f/A1']); f.ok(['integrate', 'f/A1', '--file', '-'], 'feat: a');
  assert.deepEqual(log().slice(2).map((l) => l.replace(/^(send) .*feedback.*/, '$1')), [
    'open ["claude",false]', 'task.started "running"', 'task.reported "reported"', 'send', 'task.sentBack "more"', 'task.reported "reported"',
    'task.gated "gate_passed"', 'task.submitted "inbox"', 'user.needed ["review A1"]', 'task.accepted "ai_review"', 'task.reviewed "approved"', 'task.integrated "integrated"', 'flow.finished "f"',
  ]);
  const guide = f.ok(['guide']);
  assert.match(guide, /## Where it runs: on paper\n\n## From me\n\n## The user's review commands\n\n- `taskflow map \[REF\]`: draws it\n[\s\S]*## The repos/);
  assert.doesNotMatch(guide, /\bRex\b/);
  assert.equal(existsSync(join(f.root, 'rex.log')), false, 'the core never calls Rex itself');
});

test('hooks that cannot work are refused, and an action can replace the one of a kit', () => {
  const f = setup();
  const hooks = (body: string) => f.configure(f.config, body);
  hooks('{ use: [] }');
  f.fails(['ls'], /nothing handles coordinator.here, implementer.open/);
  hooks("{ use: [tf.kits.rex()], on: { 'task.report': () => {} } }");
  f.fails(['ls'], /config: unknown event "task.report"/);
  hooks("{ use: [tf.kits.rex()], actions: { 'implementer.open': async () => 'x' } }");
  f.ok(f.plan([{ id: 'A1', repo: 'api', category: 'logic' }]));
  f.ok(['plan', 'approve', 'f', '--quote', 'go']);
  f.fails(['start', 'f/A1'], /implementer.open is async/);
  assert.equal(f.status('A1').status, 'blocked');

  // The kit's defaults, one action of the user's own, and a quoted shell command.
  hooks(`{ use: [tf.kits.rex()], on: { 'task.started': ({ task }) => { tf.sh\`echo \${"it's " + task.id} > ${f.root}/said\`; } } }`);
  f.ok(['start', 'f/A1']);
  assert.equal(readFileSync(join(f.root, 'said'), 'utf8'), "it's A1\n");
  f.work('api', 'A1', 'echo one > a');
  f.ok(['gate', 'f/A1', '--no-check']);
  // How to review is the user's to set up: without that, they get the command, and no pane opens.
  const range = '[0-9a-f]{40}\\.\\.[0-9a-f]{40}';
  assert.match(f.ok(['submit', 'f/A1', '--complexity', 'low', '--file', '-'], 's'), new RegExp(`Review it with \`git -C ${f.wt('api', 'A1')} diff ${range}\`\\. The implementer is in the tab "A1 T"`));
  assert.doesNotMatch(readFileSync(join(f.root, 'rex.log'), 'utf8'), /new_split|new_layer/);
  hooks(`{ use: [tf.kits.rex()], actions: { 'review.open': ({ task, tab, range }) => ({ pane: tf.rex.split({ tab, cwd: task.worktree, name: 'd', argv: ['tool', range], side: 'right', ratio: 0.5 }), where: 'here' }) } }`);
  assert.match(f.ok(['review', 'f/A1']), /Review it here\./);
  assert.match(readFileSync(join(f.root, 'rex.log'), 'utf8'), new RegExp(`new_split .*"side":"after","ratio":0.5,.*"tool","${range}"`));
});

test('a database from before hooks keeps its tabs, and its old needs are not news', () => {
  const f = setup();
  f.ok(f.plan([{ id: 'A1', repo: 'api', category: 'logic' }]), '', { REX_BLOCK: 'block:co' });
  f.ok(['plan', 'approve', 'f', '--quote', 'go']);
  f.ok(['start', 'f/A1']);
  f.ok(f.plan([{ id: 'A2', repo: 'api', category: 'logic' }]));
  const db = new DatabaseSync(join(f.root, 'state/taskflow.db'));
  db.exec(`ALTER TABLE tasks ADD COLUMN block_id TEXT; ALTER TABLE tasks ADD COLUMN window_id TEXT; ALTER TABLE flows ADD COLUMN coordinator_block TEXT;
    UPDATE tasks SET block_id = 'block:aa-11', window_id = 'w' WHERE id = 'A1'; UPDATE flows SET coordinator_block = coordinator;
    ALTER TABLE tasks DROP COLUMN tab; ALTER TABLE flows DROP COLUMN coordinator; ALTER TABLE flows DROP COLUMN waiting;`);
  db.close();
  f.configure(f.config, `{ use: [tf.kits.rex()], on: { 'user.needed': (e) => console.log('NEEDED ' + e.needs) } }`);
  assert.doesNotMatch(f.ok(['ls', 'f']), /NEEDED/);
  assert.deepEqual([f.status('A1').tab, f.status('A2').tab], ['block:aa-11 w', null]);
  const now = new DatabaseSync(join(f.root, 'state/taskflow.db'));
  assert.equal((now.prepare('SELECT coordinator c FROM flows').get() as any).c, 'block:co');
  now.close();
  f.work('api', 'A1', 'echo one > a');
  f.ok(['gate', 'f/A1', '--no-check']);
  assert.match(f.ok(['submit', 'f/A1', '--complexity', 'low', '--file', '-'], 's'), /NEEDED review A1/);
});

test('a config changes only what it names', () => {
  validate({ ...defaults, repos: { app: { path: '/a', base: 'main' } } });
  assert.deepEqual(merge({ a: { x: 1, y: [1, 2] }, b: 1, c: 1 }, { a: { y: [3], z: 1 }, b: null, c: undefined }), { a: { x: 1, y: [3], z: 1 }, c: 1 });

  const f = setup();
  const only = (body: string) => writeFileSync(join(f.root, 'config.mjs'), `export default (tf) => (${body});`);
  const repo = (extra = '') => only(`{ repos: { api: tf.recipes.pancakeApi({ path: ${JSON.stringify(join(f.root, 'api'))}, base: 'main' }) }, ${extra} }`);
  repo();
  const said = f.ok(['presets']);
  assert.match(said, /^claude .*implementer by task/m);
  assert.doesNotMatch(said, /gemini/, 'the defaults need only Claude');
  repo("models: { mine: { harness: 'pi', model: 'm' } }, routing: { tiers: { low: ['mine'] } }");
  assert.match(f.ok(['presets']), /low: mine . medium: opus/);
  repo("presets: { pi: null }");
  assert.doesNotMatch(f.ok(['presets']), /^pi /m);
  // A preset of the user's own wins over an earlier one made for the same harness.
  repo("defaultPreset: 'own', presets: { own: { coordinator: 'claude', implementer: 'route', reviewer: { harness: 'pi', model: 'm' }, checker: { harness: 'pi', model: 'm' } } }");
  assert.match(f.ok(f.plan([{ id: 'A1', repo: 'api', category: 'logic' }]), undefined, { CLAUDECODE: '1' }), /preset own/);

  repo('repoz: {}');
  f.fails(['ls'], /config: unknown repoz/);
  only('{}');
  f.fails(['ls'], /name at least one repo/);
  only("{ repos: { api: { path: '/a' } } }");
  f.fails(['ls'], /repo api needs a path and a base/);
  repo("models: { x: { harness: 'codex', model: 'm' } }");
  f.fails(['ls'], /model x needs a harness \(claude or pi\)/);
  rmSync(join(f.root, 'config.mjs'));
  f.fails(['ls'], /no config at .*config.mjs/);
});

test('the guide says what the skill leaves to the setup, and peek shows an implementer\'s screen', () => {
  const f = setup();
  const claude = f.ok(['guide'], '', { CLAUDECODE: '1' });
  assert.match(claude, /## Your harness: Claude Code\n[\s\S]*## Where it runs: Rex\n[\s\S]*Tabs are muted[\s\S]*`taskflow review-map \[REF\]`/);
  assert.match(claude, /\*\*api\*\*: [\s\S]*Exports the contract[\s\S]*\*\*client\*\*: [\s\S]*Exports no contract[\s\S]*Gets code generated/);
  assert.doesNotMatch(claude, /taskflow_background/);
  assert.match(f.ok(['guide'], '', { PI_CODING_AGENT: 'true' }), /## Your harness: pi\n[\s\S]*taskflow_background/);
  const config = structuredClone(f.config) as any;
  config.repos.api.notes = ['Ask before migrations.'];
  config.repos.api.implementerNotes = ['Use the factory.'];
  f.configure(config, '{ use: [tf.kits.rex({ quietTabs: false })] }');
  assert.match(f.ok(['guide']), /- Ask before migrations\./);
  assert.doesNotMatch(f.ok(['guide']), /Tabs are muted|Use the factory|nvim|review commands/);

  f.ok(f.plan([{ id: 'A1', repo: 'api', category: 'logic' }, { id: 'B1', repo: 'client', category: 'logic' }]));
  assert.match(f.ok(['brief', 'f/A1']), /## In this repo\n\n- .*`taskflow lock db -- COMMAND`\.\n- Use the factory\.\n\nYour task is f\/A1/);
  assert.doesNotMatch(f.ok(['brief', 'f/B1']), /## In this repo/);
  f.fails(['peek', 'f/A1'], /tab of f\/A1 is closed/);
  f.ok(['plan', 'approve', 'f', '--quote', 'go']);
  f.ok(['start', 'f/A1']);
  const seen = f.ok(['peek', 'f/A1']).trimEnd().split('\n');
  assert.deepEqual([seen.length, seen.at(-1)], [60, 'Do you trust this folder?']);

  // The skill names no setup. Whatever depends on one belongs in the guide.
  const skill = readFileSync(join(import.meta.dirname, '../skill/SKILL.md'), 'utf8');
  assert.doesNotMatch(skill, /\bRex\b|\brex |nvim|review-map|peanut|Pancake|cmd\+b|taskflow_background/);
});
