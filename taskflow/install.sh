#!/bin/sh
# Puts the taskflow command on the PATH, makes the skill available to Claude Code (/taskflow) and pi (/skill:taskflow),
# and gives pi the background commands the skill relies on. Links my config too.
root=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$HOME/.local/bin"
ln -sfn "$root/bin/taskflow" "$HOME/.local/bin/taskflow"
for dir in "$HOME/.claude/skills" "$HOME/.agents/skills"; do
  mkdir -p "$dir"
  ln -sfn "$root/skill" "$dir/taskflow"
done
mkdir -p "$HOME/.pi/agent/extensions"
ln -sfn "$root/pi/taskflow.ts" "$HOME/.pi/agent/extensions/taskflow.ts"
mkdir -p "$HOME/.config/taskflow"
ln -sfn "$root/config/config.ts" "$HOME/.config/taskflow/config.ts"
