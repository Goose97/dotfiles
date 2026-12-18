#!/bin/sh
# Makes the /taskflow skill available to Claude Code.
mkdir -p "$HOME/.claude/skills"
ln -sfn "$HOME/.dotfiles/taskflow/skill" "$HOME/.claude/skills/taskflow"
