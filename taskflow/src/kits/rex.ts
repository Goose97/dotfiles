import { spawnSync } from 'node:child_process';
import type { Handle, Kit } from '../hooks.ts';
import { run } from '../sh.ts';

/**
 * Runs a flow in Rex: a session per flow and a tab per implementer. How the human reviews in that tab is theirs to say, with
 * `split` and `float` to build it from.
 *
 * A handle is a pane ID. An implementer's also has its tab, after a space: closing the tab also closes panes the human
 * opened there, and it has to work when the implementer's own pane is gone.
 */
export type RexOptions = {
  /** Mute the flow's tabs except while they wait on the user. On unless this is false. */
  quietTabs?: boolean;
};

const blockOf = (h: Handle) => h.split(' ')[0];
const windowIn = (h: Handle): string | undefined => h.split(' ')[1];

/**
 * Rex looks for panes and tabs only in the caller's session, and each flow has a session of its own. So every call
 * about a pane names that session with `-s`, for which Rex also takes the ID of a pane in it.
 */
function paneOf(h: Handle | null | undefined): { session: string; window: string } | null {
  if (!h) return null;
  const block = blockOf(h);
  const r = spawnSync('rex', ['block', 'inspect', block, '-s', block, '--json'], { encoding: 'utf8' });
  if (r.status !== 0) return null;
  try {
    const out = JSON.parse(r.stdout);
    return { session: out.session_id, window: out.block.window_id };
  } catch { return null; }
}
const alive = (h: Handle | null) => paneOf(h) !== null;
const closePane = (h: Handle) => { if (alive(h)) run('rex', ['block', 'close', blockOf(h), '-s', blockOf(h)]); };

let apps: string[] | undefined;
/** The connected Rex apps. Acting on them needs Remote Control on in their settings. */
function clients(): string[] {
  if (apps) return apps;
  const list = JSON.parse(run('rex', ['client', 'ls', '--json'])).clients as { client_id: string; info?: { kind?: string }; connection_state?: string }[];
  return (apps = list.filter((x) => x.info?.kind === 'app' && x.connection_state === 'connected').map((x) => x.client_id));
}

let warned = false;
/**
 * Rex notifies whenever an agent's turn ends, and most of a flow's turn ends need no one. A muted tab is silent for
 * everything, prompts included. Muting is an action of the Rex app, not of the server: it needs the app connected, with
 * Remote Control on. When it can't be done the tabs just keep notifying, so a failure is a warning and never an error.
 */
function mute(window: string | null | undefined, muted: boolean): void {
  if (!window) return;
  try {
    for (const id of clients()) run('rex', ['-C', id, 'do', 'client.tab.mute', `window_id=${window}`, `muted=${muted}`]);
  } catch (e) {
    if (!warned) console.error(`taskflow: couldn't ${muted ? 'mute' : 'unmute'} a Rex tab, so it notifies as before: ${(e as Error).message}`);
    warned = true;
  }
}

/**
 * Gives a new flow a Rex session named after it, moves the coordinator's tab there and names the tab "coordinator".
 * The pane keeps its ID and its process, and the implementers' tabs open next to it. Only layout: a failure is a
 * warning, and the flow then runs in the session it was started from.
 */
function openFlowSession(flow: string, coordinator: Handle | null): void {
  const here = paneOf(coordinator);
  if (!here) return;
  try {
    const inView = JSON.parse(run('rex', ['session', 'inspect', here.session, '--json'])).active_window_id === here.window;
    const made = JSON.parse(run('rex', ['new', flow, '--json'])) as { session_id: string; initial_windows: { window_id: string }[] };
    try {
      run('rex', ['window', 'move', here.window, '-s', here.session, '--to', made.session_id, '--focus']);
    } catch (e) {
      run('rex', ['kill', made.session_id]); // it holds only the shell it was created with
      throw e;
    }
    run('rex', ['window', 'rename', here.window, 'coordinator', '-s', made.session_id]);
    // A session can't be created empty: close the shell it came with.
    for (const w of made.initial_windows) run('rex', ['window', 'close', w.window_id, '-s', made.session_id]);
    // Follow the tab, unless the user had another one in front.
    if (inView) for (const id of clients()) run('rex', ['-C', id, 'do', 'session.select', `session_id=${made.session_id}`, `window_id=${here.window}`]);
  } catch (e) {
    console.error(`taskflow: the Rex session for ${flow} isn't fully set up; the flow works anyway: ${(e as Error).message}`);
  }
}

type PaneOptions = { tab: Handle; cwd: string; name: string; argv: string[] };
/** It gets the directory's own mise environment, so that what runs there finds the repo's tools. */
const layout = ({ cwd, name, argv }: PaneOptions) => ({ block: { label: name, flavor: 'com.superlogical.terminal.shell', options: {
  cwd, interactive: true, command: ['sh', '-c', 'eval "$(mise env -s bash 2>/dev/null)"; exec "$0" "$@"', ...argv],
} } });
function tabOf(h: Handle) {
  const at = paneOf(h);
  if (!at) throw new Error("the implementer's tab is closed");
  return { window: at.window, call: (method: string, args: object) => run('rex', ['api', 'call', '-s', at.session, method, JSON.stringify(args)]) };
}

/** Opens a pane left of the implementer, or right of it, taking `ratio` of the width. */
export function split(o: PaneOptions & { side?: 'left' | 'right'; ratio?: number }): Handle {
  return JSON.parse(tabOf(o.tab).call('session.new_split', { anchor_id: blockOf(o.tab), direction: 'horizontal', side: o.side === 'right' ? 'after' : 'before',
    ratio: o.ratio ?? 2 / 3, focus: false, layout: layout(o) })).block_ids[0];
}

/** Opens a pane that floats over the implementer's tab. `minimized` needs a key in your Rex config that shows it. */
export function float(o: PaneOptions & { minimized?: boolean }): Handle {
  const { window, call } = tabOf(o.tab);
  const out = JSON.parse(call('session.new_layer', { window_id: window, bounds: [0.08, 0.06, 0.84, 0.88], focus: false, layout: layout(o) }));
  if (o.minimized) call('session.set_layer_state', { layer_id: out.layer_id, state: 'minimized' });
  return out.block_ids[0];
}

const guide = (o: RexOptions) => `## Where it runs: Rex

**Each flow has its own Rex session.** The first \`plan import\` of a flow creates a session named after it, moves your tab
there, and renames the tab to "coordinator"; implementers' tabs open beside it. You keep running through the move. Don't
create, move or rename any of it yourself. If the import warns that the session isn't fully set up, tell the user once and
carry on.
${o.quietTabs === false ? `
Rex notifies the user whenever an agent's turn ends, yours included.` : `
**Tabs are muted.** Rex notifies the user whenever an agent's turn ends, so taskflow mutes this flow's tabs, yours
included, and unmutes yours only for a turn that ends with something new waiting on the user. Without \`needs-user\` where
the skill asks for it, your tab stays silent and they don't know you stopped. An implementer's tab is muted too, so the
user hasn't heard of a prompt it stands at. If a command warns that it couldn't mute a tab, tell the user once that Remote
Control is off in Rex's settings, and carry on: the tabs then notify as they used to.`}`;

export function rexKit(o: RexOptions = {}): Kit {
  const quiet = o.quietTabs === false ? () => {} : mute;
  return {
    name: 'rex',
    guide: guide(o),
    actions: {
      'coordinator.here': () => process.env.REX_BLOCK ?? null,
      'implementer.open': ({ label, cwd, argv, forUser }) => {
        const session = process.env.REX_BLOCK ?? process.env.REX_SESSION; // the pane first: its tab may have moved to the flow's session
        if (!session) throw new Error('not inside Rex: set REX_SESSION');
        const out = run('rex', ['window', 'new', '-s', session, label, '-c', cwd, '--focus=false', '--json', '--', ...argv]);
        const block = out.match(/"(block:[0-9a-f-]+)"/)?.[1];
        if (!block) throw new Error('Rex did not return a pane ID');
        const window = paneOf(block)?.window;
        // An implementer's turn ends are for the coordinator.
        if (!forUser) quiet(window, true);
        return window ? `${block} ${window}` : block;
      },
      'implementer.send': ({ tab, text }) => {
        const block = blockOf(tab);
        run('rex', ['send', '-s', block, '-b', block, text]);
        run('rex', ['send-key', '-s', block, '-b', block, 'enter']);
      },
      'implementer.alive': ({ tab }) => alive(tab),
      'implementer.peek': ({ tab }) => run('rex', ['capture', '-s', blockOf(tab), '-b', blockOf(tab), '--trim']),
      'implementer.close': ({ tab, coordinator }) => {
        const at = paneOf(tab);
        const window = windowIn(tab) ?? at?.window;
        // With the implementer's pane gone, the window is still in the coordinator's session.
        const session = at?.session ?? paneOf(coordinator)?.session;
        const target = window ? [window, ...(session ? ['-s', session] : [])] : null;
        if (target && spawnSync('rex', ['window', 'inspect', ...target, '--json']).status === 0) run('rex', ['window', 'close', ...target]);
        closePane(tab);
      },
      'pane.alive': ({ pane }) => alive(pane),
      'pane.close': ({ pane }) => closePane(pane),
    },
    on: {
      'flow.created': ({ flow, coordinator }) => openFlowSession(flow, coordinator),
      'coordinator.quiet': ({ coordinator, quiet: q }) => quiet(paneOf(coordinator)?.window, q),
      'coordinator.moved': ({ from }) => quiet(paneOf(from)?.window, false),
      // The human works in the implementer's tab while they review or have taken over, and may ask it things.
      'task.submitted': ({ task }) => { if (task.tab) quiet(windowIn(task.tab), false); },
      'task.takenOver': ({ task }) => { if (task.tab && alive(task.tab)) quiet(windowIn(task.tab), false); },
      'task.sentBack': ({ task }) => { if (task.tab) quiet(windowIn(task.tab), true); },
    },
  };
}
