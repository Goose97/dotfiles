import { type Config, type RepoConfig } from './config.ts';
import { currentHarness, harness, HARNESSES } from './harness/index.ts';
import { guides } from './hooks.ts';

const bullets = (list: string[]) => list.map((s) => `- ${s}`).join('\n');

/** What the skill can't know: how this user's harness, hooks and repos work. The coordinator reads it before anything else. */
export function guide(c: Config): string {
  const here = currentHarness();
  const parts = (here ? [here] : HARNESSES).map((h) => `## Your harness: ${harness(h).title}\n\n${harness(h).guide}`);
  return ['# How taskflow is set up here', ...parts, ...guides(), ...review(c), `## The repos\n\n${Object.entries(c.repos).map(([name, r]) => repo(name, r)).join('\n\n')}`].join('\n\n');
}

function review(c: Config): string[] {
  const own = Object.entries(c.reviewCommands ?? {});
  return own.length ? [`## The user's review commands\n\n${bullets(own.map(([name, x]) => `\`taskflow ${name} [REF]\`: ${x.help}`))}\n\nREF defaults to the task whose worktree it runs in. \`--force\` runs it on a task that isn't waiting for review.`] : [];
}

function repo(name: string, r: RepoConfig): string {
  return `**${name}**: \`${r.path}\`, feature branches start from \`${r.base}\`\n${bullets([
    r.contract ? 'Exports the contract: integrating a `contract` task here makes a new version of it.' : 'Exports no contract: here `contract` is only a label for the review.',
    ...(r.applyContract ? ['Gets code generated from the contract, at the start of a task and with `contract apply`.'] : []),
    ...(r.testLock ? ['Tests share something between worktrees. The gate and the implementers take turns by themselves.'] : []),
    ...(r.notes ?? []),
  ])}`;
}

/** The same for an implementer: only what concerns the repo it works in. */
export function repoBrief(r: RepoConfig): string {
  const list = [
    ...(r.testLock ? [`All worktrees share what the tests use, so run each test command as \`taskflow lock ${r.testLock} -- COMMAND\`.`] : []),
    ...(r.implementerNotes ?? []),
  ];
  return list.length ? `## In this repo\n\n${bullets(list)}\n\n` : '';
}
