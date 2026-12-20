/**
 * Background commands for a taskflow coordinator running in pi, which has none of its own: the
 * taskflow_background tool starts `peanut taskflow ...` and returns at once, and the command's output comes back
 * as a message that wakes the coordinator when it is idle. So the user can talk to the coordinator while it waits.
 *
 * The tool stays out of other sessions (implementers, reviewers): it turns on once the taskflow skill loads.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';

const TOOL = 'taskflow_background';
const KEEP = 20_000;

export default function (pi: ExtensionAPI) {
  const running = new Map<number, { args: string[]; child: ChildProcess }>();
  let next = 1;

  const activate = () => {
    const active = pi.getActiveTools();
    if (!active.includes(TOOL)) pi.setActiveTools([...active, TOOL]);
  };
  pi.on('input', async (event) => {
    if (/^\/skill:taskflow\b/.test(event.text ?? '')) activate();
    return { action: 'continue' };
  });
  pi.on('tool_call', async (event) => {
    const path = (event.input as { path?: unknown })?.path;
    if (event.toolName === 'read' && typeof path === 'string' && /taskflow\/SKILL\.md$/.test(path)) activate();
  });
  // A wait has no one to report to once the session is gone. Other commands finish their work: the state is in taskflow.
  pi.on('session_shutdown', async () => {
    for (const { args, child } of running.values()) if (args[0] === 'wait') child.kill();
  });

  pi.registerTool({
    name: TOOL,
    label: 'taskflow (background)',
    defaultActive: false,
    description: 'Runs `peanut taskflow ARGS...` in the background and returns at once. When the command exits, its output arrives as a message, which starts a turn if you are idle. Use it where the taskflow skill says to run something in the background, then end your turn unless there is other work.',
    parameters: Type.Object({
      args: Type.Array(Type.String(), { minItems: 1, description: 'The arguments after "peanut taskflow", one per item, e.g. ["wait", "my-flow", "--since", "120"]' }),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const { args } = params as { args: string[] };
      const n = next++;
      const line = `peanut taskflow ${args.join(' ')}`;
      // Its own process group, so Ctrl+C in pi doesn't reach it.
      const child = spawn('peanut', ['taskflow', ...args], { cwd: ctx.cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      const keep = (b: Buffer) => { out = (out + b.toString()).slice(-KEEP); };
      child.stdout?.on('data', keep);
      child.stderr?.on('data', keep);
      running.set(n, { args, child });
      const done = (how: string) => {
        if (!running.delete(n)) return;
        pi.sendMessage(
          { customType: 'taskflow', display: true, content: `Background #${n} \`${line}\` ${how}:\n${out.trim() || '(no output)'}` },
          { triggerTurn: true, deliverAs: 'followUp' },
        );
      };
      child.on('error', (e) => done(`failed to start: ${e.message}`));
      child.on('close', (code, signal) => done(signal ? `was stopped by ${signal}` : `exited with ${code}`));
      return {
        content: [{ type: 'text', text: `Started #${n}: ${line}. Its output arrives as a message when it exits.` }],
        details: { n, args },
      };
    },
  });
}
