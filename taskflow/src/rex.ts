import { spawnSync } from 'node:child_process';
import { run } from './sh.ts';

/**
 * Rex looks for panes and tabs only in the caller's session, and each flow has a session of its own. So every call
 * about a pane names that session with `-s`, for which Rex also takes the ID of a pane in it.
 */
export function paneOf(block: string | null | undefined): { session: string; window: string } | null {
  if (!block) return null;
  const r = spawnSync('rex', ['block', 'inspect', block, '-s', block, '--json'], { encoding: 'utf8' });
  if (r.status !== 0) return null;
  try {
    const out = JSON.parse(r.stdout);
    return { session: out.session_id, window: out.block.window_id };
  } catch { return null; }
}

let apps: string[] | undefined;
/** The connected Rex apps. Acting on them needs Remote Control on in their settings. */
export function clients(): string[] {
  if (apps) return apps;
  const list = JSON.parse(run('rex', ['client', 'ls', '--json'])).clients as { client_id: string; info?: { kind?: string }; connection_state?: string }[];
  return (apps = list.filter((x) => x.info?.kind === 'app' && x.connection_state === 'connected').map((x) => x.client_id));
}

/**
 * Gives a new flow a Rex session named after it, moves the coordinator's tab there and names the tab "coordinator".
 * The pane keeps its ID and its process, and the implementers' tabs open next to it. Only layout: a failure is a
 * warning, and the flow then runs in the session it was started from.
 */
export function openFlowSession(flow: string): void {
  const block = process.env.REX_BLOCK;
  const here = paneOf(block);
  if (!block || !here) return;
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
