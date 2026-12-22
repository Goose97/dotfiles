#!/bin/sh
# Makes the taskflow skill available to Claude Code (/taskflow) and pi (/skill:taskflow), and gives pi the
# background commands the skill relies on. Links my config too.
for dir in "$HOME/.claude/skills" "$HOME/.agents/skills"; do
  mkdir -p "$dir"
  ln -sfn "$HOME/.dotfiles/taskflow/skill" "$dir/taskflow"
done
mkdir -p "$HOME/.pi/agent/extensions"
ln -sfn "$HOME/.dotfiles/taskflow/pi/taskflow.ts" "$HOME/.pi/agent/extensions/taskflow.ts"
mkdir -p "$HOME/.config/taskflow"
ln -sfn "$HOME/.dotfiles/taskflow/config/config.ts" "$HOME/.config/taskflow/config.ts"
