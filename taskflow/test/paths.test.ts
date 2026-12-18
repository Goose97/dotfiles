import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pathsIn } from '../src/paths.ts';

test('paths in a spec resolve to files, and code that only looks like a path does not', () => {
  const files = ['CLAUDE.md', 'lib/CLAUDE.md', 'lib/a/node.ex', 'packages/core/lib/main.dart', 'packages/wm/lib/main.dart', 'packages/wm/lib/ui/view.dart', 'lib/x/one.ex', 'lib/y/one.ex'];
  const doc = 'In `packages/core`: `lib/main.dart:12`, `ui/view.dart`, `node.ex`, `lib/a/new.ex`, `src/new.dart`, `x/../../etc/a.conf`, `one.ex`, '
    + '`Mod.fun/2`, `metadata.header`, `CLAUDE.md`, `GET /a/b.json`, `constructor`\n```\n`lib/x/one.ex`\n```\n';
  assert.deepEqual(pathsIn(doc, '/r', files), {
    'lib/main.dart:12': '/r/packages/core/lib/main.dart:12', 'ui/view.dart': '/r/packages/wm/lib/ui/view.dart',
    'node.ex': '/r/lib/a/node.ex', 'lib/a/new.ex': '/r/lib/a/new.ex', 'src/new.dart': 'src/new.dart', 'CLAUDE.md': '/r/CLAUDE.md',
  });
});
