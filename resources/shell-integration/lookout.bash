# Adapted from VS Code shellIntegration-bash.sh (Microsoft Corporation, MIT license).
# https://github.com/microsoft/vscode/blob/main/src/vs/workbench/contrib/terminal/common/scripts/shellIntegration-bash.sh
[[ ${__lookout_installed:-} == 1 ]] && return
__lookout_installed=1

# --init-file replaces .bashrc. Reproduce login startup explicitly because Bash
# ignores --init-file when --login is present. A manually sourced copy skips this.
if [[ ${LOOKOUT_SHELL_INTEGRATION:-} == 1 ]]; then
  if [[ ${LOOKOUT_SHELL_LOGIN:-} == 1 ]]; then
    [[ -r /etc/profile ]] && . /etc/profile
    if [[ -r ~/.bash_profile ]]; then
      . ~/.bash_profile
    elif [[ -r ~/.bash_login ]]; then
      . ~/.bash_login
    elif [[ -r ~/.profile ]]; then
      . ~/.profile
    fi
  elif [[ -r ~/.bashrc ]]; then
    . ~/.bashrc
  fi
fi
unset LOOKOUT_SHELL_LOGIN
__lookout_nonce=${LOOKOUT_NONCE:-}
unset LOOKOUT_NONCE

# Use the caller's local variable so each marker avoids a subshell fork.
__lookout_escape() {
  local LC_ALL=C value=${1:-} prefix char token
  if [[ $value != *[$'\x01'-$'\x1f'\\';']* ]]; then
    __lookout_escaped=$value
    return
  fi
  if [[ $value == *\\* ]]; then value=${value//\\/\\\\}; fi
  if [[ $value == *';'* ]]; then value=${value//;/\\x3b}; fi
  if [[ $value == *$'\n'* ]]; then value=${value//$'\n'/\\x0a}; fi
  if [[ $value == *$'\r'* ]]; then value=${value//$'\r'/\\x0d}; fi
  if [[ $value == *$'\t'* ]]; then value=${value//$'\t'/\\x09}; fi
  while [[ $value == *[$'\x01'-$'\x1f']* ]]; do
    prefix=${value%%[$'\x01'-$'\x1f']*}
    char=${value:${#prefix}:1}
    printf -v token '\\x%02x' "'$char"
    value=${value//"$char"/"$token"}
  done
  __lookout_escaped=$value
}

__lookout_emit_command() {
  local __lookout_escaped
  __lookout_escape "$1"
  printf '\e]633;E;%s;%s\a\e]633;C\a' "$__lookout_escaped" "$__lookout_nonce"
}

__lookout_resolve_cwd() {
  # Reuse only successful filesystem conversions. A link can be retargeted
  # under the same PWD, and a prompt hook can change the command or locale.
  local p=${PWD:-} pa=${PATH:-} la=${LC_ALL:-} lc=${LC_CTYPE:-} lg=${LANG:-} cwd __lookout_escaped
  local key="${#p}:$p:${#pa}:$pa:${#la}:$la:${#lc}:$lc:${#lg}:$lg:${BASH_CMDS[cygpath]-}"
  local cache=1
  if declare -F cygpath >/dev/null 2>&1 || alias cygpath >/dev/null 2>&1; then cache=0; fi
  if [[ $cache == 1 ]] && builtin test "$key" = "$__lookout_cwd_key" && [[ $p -ef $__lookout_cwd_raw ]]; then
    return
  fi
  __lookout_cwd_key=''
  cwd=$p
  if command -v cygpath >/dev/null 2>&1 && cwd=$(cygpath -m "$p"); then
    if [[ $cache == 1 && -n $cwd && $p -ef $cwd ]]; then
      __lookout_cwd_key=$key
      __lookout_cwd_raw=$cwd
    fi
  fi
  __lookout_escape "$cwd"
  __lookout_cwd_escaped=$__lookout_escaped
}

__lookout_restore_status() { return "$1"; }

__lookout_in_command=1
__lookout_prompt_seen=0
__lookout_command=''
__lookout_cwd_key=''
__lookout_cwd_raw=''
__lookout_cwd_escaped=''
__lookout_history_id=''
__lookout_wrapped_ps1=''
__lookout_original_prompt_command=(${PROMPT_COMMAND[@]+"${PROMPT_COMMAND[@]}"})
# Parse the shell-quoted trap output, preserving quotes and multiline trap bodies.
__lookout_trap_parts=()
eval "__lookout_trap_parts=( $(trap -p DEBUG) )"
__lookout_original_debug=${__lookout_trap_parts[2]:-}
unset __lookout_trap_parts

__lookout_debug() {
  local status=$1 command=$2 history_line
  if [[ $__lookout_in_command == 0 && $command != __lookout_prompt* ]]; then
    __lookout_in_command=1
    # History retains compound commands and unexpanded aliases. Fall back to
    # BASH_COMMAND when history is disabled/ignorespace suppresses this entry.
    __lookout_command=$command
    history_line=$(HISTTIMEFORMAT= builtin history 1)
    if [[ $history_line =~ ^[[:space:]]*([0-9]+)[[:space:]]+(.*)$ && ${BASH_REMATCH[1]} != "$__lookout_history_id" ]]; then
      __lookout_command=${BASH_REMATCH[2]}
    fi
    __lookout_emit_command "$__lookout_command"
  fi
  return "$status"
}

__lookout_prompt() {
  local status=$? command history_line
  __lookout_in_command=1
  if [[ $__lookout_prompt_seen == 1 ]]; then
    if [[ -n $__lookout_command ]]; then
      printf '\e]633;D;%s\a' "$status"
    else
      printf '\e]633;D\a'
    fi
  fi
  # Preserve all original PROMPT_COMMAND entries, including their incoming $?.
  __lookout_restore_status "$status"
  for command in "${__lookout_original_prompt_command[@]}"; do
    eval "$command"
  done
  __lookout_resolve_cwd
  printf '\e]633;P;Cwd=%s\a' "$__lookout_cwd_escaped"
  if builtin test "${PS1:-}" != "$__lookout_wrapped_ps1"; then
    __lookout_wrapped_ps1='\[\e]633;A\a\]'${PS1:-}'\[\e]633;B\a\]'
    PS1=$__lookout_wrapped_ps1
  fi
  history_line=$(HISTTIMEFORMAT= builtin history 1)
  __lookout_history_id=''
  if [[ $history_line =~ ^[[:space:]]*([0-9]+) ]]; then __lookout_history_id=${BASH_REMATCH[1]}; fi
  __lookout_command=''
  __lookout_prompt_seen=1
  __lookout_in_command=0
  return "$status"
}

# Array assignment also removes any old entries after index zero.
PROMPT_COMMAND=(__lookout_prompt)
# The original DEBUG body still runs for every event; no trap is discarded.
trap '__lookout_debug "$?" "$BASH_COMMAND"; eval "$__lookout_original_debug"' DEBUG

if [[ -n ${LOOKOUT_STARTUP_COMMAND:-} ]]; then
  __lookout_startup=$LOOKOUT_STARTUP_COMMAND
  unset LOOKOUT_STARTUP_COMMAND
  __lookout_command=$__lookout_startup
  __lookout_prompt_seen=1
  printf '\e]633;A\a\e]633;B\a'
  __lookout_emit_command "$__lookout_startup"
  eval "$__lookout_startup"
fi
