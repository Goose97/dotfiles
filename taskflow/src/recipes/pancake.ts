import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RepoConfig } from '../config.ts';

/** How to work in the Pancake repos. What you pass replaces the recipe's own: at least `path`, where your clone is. */
type Mine = Partial<RepoConfig> & { path: string };

const SQUASH = 'PRs are squash-merged, so for a large flow suggest stacked PRs.';

export const pancakeApi = (mine: Mine): RepoConfig => ({
  base: 'origin/develop',
  link: ['.env'],
  seed: ['deps', '_build', 'priv/native', 'native/backup_oprf/target'],
  setup: ['mise trust -q mise.toml', 'mise exec -- mix deps.get'],
  gate: ['mise exec -- mix format --check-formatted'],
  // Every worktree uses the same test database.
  testLock: 'api-test',
  notes: [SQUASH, "A contract has to reach the API's deployed dev environment before client CI can generate the SDK it needs."],
  contract: {
    command: 'mise exec -- mix openapi.spec.yaml --spec WorkcakeWeb.OpenApiSpec --start-app=false --vendor-extensions=false',
    files: { 'index.yaml': 'openapi.yaml', 'error_codes.yaml': 'priv/error_codes.yml', 'notification_payloads.yaml': 'priv/notification_payloads.yml' },
  },
  ...mine,
});

export const pancakeClient = (mine: Mine): RepoConfig => ({
  base: 'origin/develop',
  link: ['.env'],
  seedIgnored: { exclude: [
    '(^|/)(build|\\.dart_tool|Pods|ephemeral|\\.symlinks|\\.gradle|\\.idea|xcuserdata|\\.lexical|example|coverage|target)/',
    '(^|/)\\.aider', '\\.(log|profraw|DS_Store)$', '(^|/)\\.DS_Store$', '(^|/)\\.env', 'flutter-plugins', '(^|/)\\.openapi-tmp',
  ] },
  setup: ['mise trust -q mise.toml', 'mkdir -p build/ios/SourcePackages build/macos/SourcePackages', 'mise exec -- flutter pub get', 'mise run --force core_gen_intl'],
  gate: [dartFormat()],
  notes: [SQUASH],
  applyContract: { command: 'mise exec -- bash scripts/run_openapi_generator.sh --source local', env: serveContract },
  ...mine,
});

/** Checks the format of the Dart files a task changed. `tool` picks a Flutter version, for a repo whose mise.toml doesn't. */
export const dartFormat = (tool = '') =>
  `files=$(git diff --name-only --diff-filter=ACMR "$TASKFLOW_BASE" -- '*.dart'); [ -z "$files" ] || echo "$files" | tr '\\n' '\\0' | xargs -0 mise exec ${tool ? `${tool} ` : ''}-- dart format --output=none --set-exit-if-changed`;

/**
 * The client's SDK generator only downloads from a server, so it runs unmodified with a `curl` in front of it that
 * serves the contract's files. If that script changes how it downloads, fix it here.
 */
function serveContract(dir: string): Record<string, string> {
  writeFileSync(join(dir, 'curl'), `#!/bin/bash
out=""; url=""
while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift 2;; http*) url="$1"; shift;; *) shift;; esac; done
src="$TASKFLOW_CONTRACT/\${url##*/}"
case "$url" in */api/v2/openapi/*) ;; *) echo "taskflow: unexpected download $url" >&2; exit 1;; esac
[ -f "$src" ] && [ -n "$out" ] || { echo "taskflow: no contract file for $url" >&2; exit 1; }
cp "$src" "$out"
`);
  chmodSync(join(dir, 'curl'), 0o755);
  return { PATH: `${dir}:${process.env.PATH}` };
}
