# `peanut wt switch` prints a worktree path; a script can't cd its parent shell, so do it here.
peanut() {
  if [[ $1 == wt && ( $2 == switch || $2 == sw ) ]]; then
    local dir
    dir=$(command peanut "$@") || return
    [[ -n $dir ]] && cd "$dir"
  else
    command peanut "$@"
  fi
}
alias pn='peanut'
