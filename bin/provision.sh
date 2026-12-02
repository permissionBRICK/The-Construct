#!/usr/bin/env bash
#
# Non-interactive provisioning entrypoint.
#
# Drives the full setup chain without any prompts, suitable for programmatic
# (e.g. SSH-driven) provisioning such as Provision-AgentVM.ps1. All inputs come
# from environment variables with sensible defaults; nothing reads stdin.
#
# Run as root (the Windows host script invokes it via sudo):
#   sudo env AI_TOOLS=opencode,claude-code PROJECTS=default \
#     bash /opt/construct/repo/bin/provision.sh
#
# Exit contract (consumed by Provision-AgentVM.ps1):
#   0 = every step completed cleanly
#   3 = provisioning reached the end, but one or more optional steps failed
#   any other non-zero value = a critical step failed and provisioning stopped
#
# Step criticality is deliberately coarse at the orchestration boundary:
#
#   CRITICAL | root privilege; core bootstrap/base prerequisites; config.env
#            | writes; root SSH key setup when enabled
#   OPTIONAL | sudoers convenience; SMB; each selected AI tool; construct CLI;
#            | runtime config; MCP; SDKs; git identity/credential seeding;
#            | project checkout/commands; service restarts; VS Code; timestamps;
#            | the browser console gateway (its image comes from Docker Hub)
#
# A critical step is limited to work without which the VM is unusable or the host
# can be locked out. Everything else reaches the final loud failure summary so a
# transient network/package/service failure does not hide later independent work.
#
# Every step body in this file is invoked INDIRECTLY -- `run_step <criticality>
# "<title>" <function> [args]` calls it through "$@" -- which ShellCheck cannot
# see, so it reports each of them as unreachable code. That is the one diagnostic
# this file would otherwise be full of, and it hides real findings.
# shellcheck disable=SC2317
set -euo pipefail

# Colourised logging helpers. Emit ANSI colour when either stream is a terminal
# or the caller forces it (the SSH provisioning stream sets FORCE_COLOR/
# CLICOLOR_FORCE, which child processes inherit); otherwise stay plain so
# redirected/piped logs aren't littered with escape codes.
if [[ -t 1 || -t 2 || -n "${FORCE_COLOR:-}" || -n "${CLICOLOR_FORCE:-}" ]]; then
  _C_STEP=$'\033[1;36m'   # bold cyan - step headers
  _C_OK=$'\033[32m'       # green     - completion / success
  _C_WARN=$'\033[33m'     # yellow    - warnings (run continues)
  _C_ERR=$'\033[31m'      # red       - fatal errors (before exit)
  _C_DIM=$'\033[2m'       # dim       - idempotent "nothing to do" / detail
  _C_RESET=$'\033[0m'
else
  _C_STEP=''; _C_OK=''; _C_WARN=''; _C_ERR=''; _C_DIM=''; _C_RESET=''
fi
step() { printf '%s==> %s%s\n' "${_C_STEP}" "$*" "${_C_RESET}"; }
ok()   { printf '%s%s%s\n'     "${_C_OK}"   "$*" "${_C_RESET}"; }
warn() { printf '%s%s%s\n'     "${_C_WARN}" "$*" "${_C_RESET}" >&2; }
err()  { printf '%s%s%s\n'     "${_C_ERR}"  "$*" "${_C_RESET}" >&2; }
note() { printf '%s%s%s\n'     "${_C_DIM}"  "$*" "${_C_RESET}"; }

# Every command is placed in a conditional pipeline: that context suppresses
# errexit for the pipeline while pipefail still preserves the command's status.
# tee keeps output live and leaves a merged stdout/stderr log for the final tail.
_PROVISION_LOG_DIR="$(mktemp -d)"
declare -a _FAILED_TITLES=()
declare -a _FAILED_CODES=()
declare -a _FAILED_TAILS=()
declare -a _FAILED_LOG_PATHS=()

# Persistent log directory: full step logs are copied here so the host can point
# the user's AI coding agent at a readable log after provisioning finishes. The
# temp dir (_PROVISION_LOG_DIR) is deleted by _finish_provision, so without this
# the logs would be lost. Old logs are cleaned at the start of each run (only the
# current run's failures are kept).
_PERSISTENT_LOG_DIR="/var/log/construct/provision"

_sanitize_step_title() {
  local title="$1"
  title="${title//$'\n'/ }"
  title="${title//$'\r'/ }"
  title="${title//|/ }"
  printf '%s' "${title}"
}

_record_step_failure() {
  local title="$1" rc="$2" log_file="$3" tail_file persistent_file
  tail_file="${_PROVISION_LOG_DIR}/tail-${#_FAILED_TITLES[@]}.log"
  tail -n 15 "${log_file}" >"${tail_file}" 2>/dev/null || :
  # Persist the FULL log (not just the tail) so the host can cite a readable path
  # in the AI-agent fix prompt. The slug is filesystem-safe and bounded at 60 chars.
  persistent_file="${_PERSISTENT_LOG_DIR}/step-${#_FAILED_TITLES[@]}-$(_sanitize_step_title "${title}" | tr ' ' '-' | tr -cd 'A-Za-z0-9_-' | head -c 60).log"
  cp "${log_file}" "${persistent_file}" 2>/dev/null || persistent_file=""
  _FAILED_TITLES+=("${title}")
  _FAILED_CODES+=("${rc}")
  _FAILED_TAILS+=("${tail_file}")
  _FAILED_LOG_PATHS+=("${persistent_file}")
}

_print_machine_result() {
  local i
  printf '%s\n' '===CONSTRUCT-PROVISION-RESULT==='
  printf 'errors=%s\n' "${#_FAILED_TITLES[@]}"
  for ((i=0; i<${#_FAILED_TITLES[@]}; i++)); do
    # Third field: the persistent log path on the VM, so the host can cite it in
    # the AI-agent fix prompt. The path is generated code (no pipe/newline), so
    # the pipe-delimited format round-trips safely.
    printf 'error=%s|%s|%s\n' \
      "$(_sanitize_step_title "${_FAILED_TITLES[$i]}")" \
      "${_FAILED_CODES[$i]}" \
      "${_FAILED_LOG_PATHS[$i]}"
  done
  printf '%s\n' '===END-CONSTRUCT-PROVISION-RESULT==='
}

_print_human_result() {
  local critical_rc="$1" i line
  if [[ "${#_FAILED_TITLES[@]}" -eq 0 ]]; then
    ok "ALL PROVISIONING STEPS COMPLETED CLEANLY"
    return
  fi

  if [[ "${critical_rc}" -ne 0 ]]; then
    printf '%sPROVISION FAILED -- %s step(s) failed:%s\n' "${_C_ERR}" "${#_FAILED_TITLES[@]}" "${_C_RESET}"
  else
    printf '%sPROVISIONING COMPLETED WITH %s ERROR(S):%s\n' "${_C_ERR}" "${#_FAILED_TITLES[@]}" "${_C_RESET}"
  fi
  for ((i=0; i<${#_FAILED_TITLES[@]}; i++)); do
    printf '%s  - %s (exit %s)%s\n' "${_C_ERR}" "${_FAILED_TITLES[$i]}" "${_FAILED_CODES[$i]}" "${_C_RESET}"
    if [[ -s "${_FAILED_TAILS[$i]}" ]]; then
      printf '%s    last output:%s\n' "${_C_ERR}" "${_C_RESET}"
      while IFS= read -r line || [[ -n "${line}" ]]; do
        printf '%s      %s%s\n' "${_C_ERR}" "${line}" "${_C_RESET}"
      done <"${_FAILED_TAILS[$i]}"
    else
      printf '%s      (no output captured)%s\n' "${_C_ERR}" "${_C_RESET}"
    fi
  done
}

_finish_provision() {
  local critical_rc="${1:-0}" final_rc
  # Hand the busy T3 Code threads recorded at the start of the run to the resume service
  # (bin/construct-t3-resume.py). On every exit, so a failed run does not leave a record
  # behind that fires much later; `arm` drops it when T3 kept running. The host says when
  # it reboots the VM right after this run, and the resume then waits for that boot.
  if [[ "${_T3_RESUME_ARM:-false}" == "true" ]]; then
    _T3_RESUME_ARM=false
    if [[ -s "${CONSTRUCT_T3_RESUME_FILE:-/var/lib/construct/t3-resume.json}" ]]; then
      local _t3_arm=(arm)
      if [[ "${REBOOT_AFTER_PROVISION:-false}" == "true" ]]; then _t3_arm+=(--reboot-follows); fi
      run_step optional "Scheduling the resume of interrupted T3 Code threads" \
        python3 -I "${REPO_DIR}/bin/construct-t3-resume.py" "${_t3_arm[@]}"
    fi
  fi
  # Drop the "provisioning is running" marker the guest activity heartbeat reads
  # (plan §4.7). Only set on the real provisioning path, so the step-runner unit
  # test never touches it.
  if [[ -n "${_PROVISION_MARKER:-}" ]]; then rm -f "${_PROVISION_MARKER}" 2>/dev/null || true; fi
  _print_machine_result
  _print_human_result "${critical_rc}"
  rm -rf "${_PROVISION_LOG_DIR}" || true
  if [[ "${critical_rc}" -ne 0 ]]; then
    final_rc="${critical_rc}"
    [[ "${final_rc}" -eq 3 ]] && final_rc=1
  elif [[ "${#_FAILED_TITLES[@]}" -gt 0 ]]; then
    final_rc=3
  else
    final_rc=0
  fi
  exit "${final_rc}"
}

# The step's name on the host's progress bar, in one to three words. Pure (unit-tested).
_step_label() {
  case "$1" in
    "Checking root privileges") printf 'Checking access' ;;
    "Checking free disk space") printf 'Checking disk' ;;
    "Recording busy T3 Code threads") printf 'Saving T3 threads' ;;
    Granting*"passwordless sudo") printf 'Setting up sudo' ;;
    "Running core host bootstrap") printf 'Installing packages' ;;
    "Writing configuration to"*) printf 'Writing config' ;;
    "Setting up the swap file") printf 'Setting up swap' ;;
    "Installing the VM service token") printf 'Installing token' ;;
    "Requesting host port forwards"*) printf 'Requesting forwards' ;;
    "Configuring global git identity") printf 'Configuring git' ;;
    "Setting up SMB share"*) printf 'Setting up SMB' ;;
    "Setting up root SSH key") printf 'Setting up SSH' ;;
    "Installing AI tool: claude-code") printf 'Installing Claude' ;;
    "Installing AI tool: codex") printf 'Installing Codex' ;;
    "Installing AI tool: opencode") printf 'Installing OpenCode' ;;
    "Installing AI tool: antigravity") printf 'Installing Antigravity' ;;
    "Installing AI tool: "*) printf 'Installing %s' "${1#Installing AI tool: }" ;;
    "Installing T3 Code web GUI") printf 'Installing T3' ;;
    "Disabling T3 Code"*) printf 'Disabling T3' ;;
    "Recording the forwarded T3 address") printf 'Recording T3 address' ;;
    "Installing AI tool console integration") printf 'Installing integrations' ;;
    "Installing construct CLI") printf 'Installing CLI' ;;
    "Setting up reflink-seeded git worktrees") printf 'Setting up worktrees' ;;
    "Installing browser console gateway") printf 'Installing console' ;;
    "Setting up the notification spool") printf 'Setting up notifications' ;;
    "Setting up the OOM guard") printf 'Setting up OOM guard' ;;
    "Keeping pkill/pgrep off the calling shell") printf 'Guarding pkill' ;;
    "Setting up the activity heartbeat timer") printf 'Setting up heartbeat' ;;
    "Setting up the token usage timer") printf 'Setting up usage' ;;
    "Setting up endpoint refresh at boot") printf 'Setting up refresh' ;;
    "Generating runtime config") printf 'Generating config' ;;
    "Configuring MCP servers"*) printf 'Configuring MCP' ;;
    "Installing project SDKs/runtimes") printf 'Installing SDKs' ;;
    "Seeding git credentials"*) printf 'Seeding credentials' ;;
    "Checking out project repos") printf 'Cloning projects' ;;
    "Running project provisioning commands") printf 'Project commands' ;;
    "Requesting project port forwards") printf 'Project forwards' ;;
    "(Re)starting construct service") printf 'Restarting services' ;;
    "Setting up VS Code server"*) printf 'Setting up VS Code' ;;
    "Recording provisioning timestamps") printf 'Finishing' ;;
    "Scheduling the resume of interrupted T3 Code threads") printf 'Resuming T3 threads' ;;
    *) printf '%s' "$1" | awk '{ print $1 (NF > 1 ? " " $2 : "") (NF > 2 ? " " $3 : "") }' | tr -d '\n' ;;
  esac
}

run_step() {
  local criticality="$1" title="$2" rc log_file
  shift 2
  case "${criticality}" in
    critical|optional) ;;
    *) printf '%srun_step: invalid criticality: %s%s\n' "${_C_ERR}" "${criticality}" "${_C_RESET}"; return 2 ;;
  esac

  # One countable marker per step for the host's progress bar (label|title); the host shows the label.
  local shown
  shown="$(_sanitize_step_title "${title}")"
  printf '::construct-step %s|%s\n' "$(_step_label "${shown}")" "${shown}"
  step "${title}"
  log_file="${_PROVISION_LOG_DIR}/step-$(( ${#_FAILED_TITLES[@]} + 1 ))-${RANDOM}.log"
  if "$@" 2>&1 | tee "${log_file}"; then
    rm -f "${log_file}"
    return 0
  else
    rc=$?
  fi

  _record_step_failure "${title}" "${rc}" "${log_file}"
  rm -f "${log_file}"
  if [[ "${criticality}" == "optional" ]]; then
    printf '%sSTEP FAILED (continuing): %s (exit %s)%s\n' "${_C_ERR}" "${title}" "${rc}" "${_C_RESET}"
    return 0
  fi

  printf '%sSTEP FAILED (critical): %s (exit %s)%s\n' "${_C_ERR}" "${title}" "${rc}" "${_C_RESET}"
  _finish_provision "${rc}"
}

# ── Free-disk preflight ──────────────────────────────────────────────────────
# A full VM disk is the single most misleading failure mode this script has, so
# it is checked BEFORE anything installs. ext4 (the root file system of VMs installed
# before the XFS default; XFS has no such reserve) reserves 5% of every filesystem
# for uid 0, which makes a full disk look like a permission bug: root's own
# writes keep succeeding while every write as another user fails with a cryptic
# errno. The field report was exactly that -- root's git identity was written,
# and the same three writes for the agent user died with
#   error: failed to write new configuration file /home/agent/.gitconfig.lock
# which is git's message for a failed write(2) (ENOSPC/EDQUOT), NOT for a
# permission or lock problem. So: state the free space up front, and stop rather
# than emit a screenful of unrelated-looking errors from a disk that is full.
_DISK_FULL_KB="${_DISK_FULL_KB:-262144}"   # 256 MiB -- below this, stop
_DISK_LOW_KB="${_DISK_LOW_KB:-2097152}"    # 2 GiB   -- below this, warn

# "full" | "low" | "ok" for a free-space reading in KiB. Pure (unit-tested).
_disk_verdict() {
  local avail_kb="$1"
  if [[ -z "${avail_kb}" || ! "${avail_kb}" =~ ^[0-9]+$ ]]; then printf 'unknown'; return 0; fi
  if (( avail_kb < _DISK_FULL_KB )); then printf 'full'
  elif (( avail_kb < _DISK_LOW_KB )); then printf 'low'
  else printf 'ok'; fi
}

# df's Avail column already excludes the root reserve, i.e. it is what an
# unprivileged write actually has left -- which is the number that matters here.
_df_field() { df -P -k "$1" 2>/dev/null | awk 'NR==2 {print $'"$2"'}'; }

# Report free space on every filesystem provisioning writes to (deduped by
# device, since / /home /root/repos are usually one filesystem). Returns 1 when
# any of them is full, unless ALLOW_LOW_DISK=true downgrades that to a warning.
check_disk_space() {
  local rc=0 seen="" path dev avail used verdict
  for path in / /home "${WORKSPACE_ROOT:-/root/repos}" /var; do
    [[ -d "${path}" ]] || continue
    dev="$(_df_field "${path}" 1)"
    [[ -n "${dev}" ]] || continue
    case " ${seen} " in *" ${dev} "*) continue ;; esac
    seen="${seen} ${dev}"
    avail="$(_df_field "${path}" 4)"
    used="$(_df_field "${path}" 5)"
    verdict="$(_disk_verdict "${avail}")"
    case "${verdict}" in
      ok)   ok   "  ${path} (${dev}): $((avail / 1048576)) GiB free, ${used} used" ;;
      low)  warn "  ${path} (${dev}): only $((avail / 1024)) MiB free (${used} used) -- installs may run out of space" ;;
      full)
        err "  ${path} (${dev}): only $((avail / 1024)) MiB free (${used} used) -- the disk is FULL"
        err "  On ext4 (VMs installed before the XFS default) root's 5% reserve lets root-owned writes succeed while writes as"
        err "  ${SSH_USER:-agent} fail with confusing errors (e.g. git: 'failed to write new configuration file"
        err "  /home/${SSH_USER:-agent}/.gitconfig.lock'). Free space on the VM or grow its disk, then re-provision."
        err "  Set ALLOW_LOW_DISK=true to provision anyway."
        rc=1
        ;;
      *)    note "  ${path} (${dev}): free space unknown" ;;
    esac
  done
  if [[ "${rc}" -ne 0 && "${ALLOW_LOW_DISK:-false}" == "true" ]]; then
    warn "  ALLOW_LOW_DISK=true -- continuing on a full disk; later steps may fail"
    rc=0
  fi
  return "${rc}"
}

# Explain a failed `git config` write for one user. git prints "failed to write
# new configuration file <path>.lock" (exit 4) only when the write(2) into the
# lock file failed -- the filesystem is out of space or over quota -- never for a
# permission or locking problem. Thanks to the same 5% root reserve this appears
# as root's identity being written while the agent user's three writes all fail,
# so say what actually happened instead of leaving three cryptic git lines.
_git_write_diag() {
  local user="$1" home="$2" avail
  avail="$(_df_field "${home}" 4)"
  [[ "${avail}" =~ ^[0-9]+$ ]] || return 0
  if [[ "$(_disk_verdict "${avail}")" != "ok" ]]; then
    warn "  ^ not a permissions problem: the filesystem holding ${home} has only"
    warn "    $((avail / 1024)) MiB free, so git could not write ${user}'s config."
    warn "    Free space on the VM, then re-provision."
  fi
}

# The plain-Bash unit test sources only the runner; no VM paths or root-only
# provisioning actions are touched in that mode.
if [[ "${CONSTRUCT_STEP_RUNNER_ONLY:-false}" == "true" ]]; then
  return 0 2>/dev/null || exit 0
fi

REPO_DIR="${REPO_DIR:-/opt/construct/repo}"
CONFIG_FILE="${CONFIG_FILE:-/etc/construct/config.env}"

require_root() {
  if [[ "${EUID}" -ne 0 ]]; then
    printf 'Run with sudo: sudo bash %s/bin/provision.sh\n' "${REPO_DIR}"
    return 1
  fi
}
run_step critical "Checking root privileges" require_root

# PROVISION_PHASE=project-commands runs ONLY the project checkout and the project
# provisioning commands. A reinstall that restores a saved config defers both
# (DEFER_PROJECT_COMMANDS) and runs them this way after the restore: the checkout then
# clones with the VM's restored credential store and git config (per-path credential
# matching, project-scoped tokens -- what the host PC cannot verify for it), and the
# commands see the restored ~/.secrets, tokens and machine identity. The main run's
# failure logs are kept; the result block is the same one the host already parses.
if [[ "${PROVISION_PHASE:-}" == "project-commands" ]]; then
  # The restore brought the old VM's busy T3 threads along; _finish_provision schedules them.
  _T3_RESUME_ARM=true
  mkdir -p "${_PERSISTENT_LOG_DIR}"
  _PROVISION_MARKER="${_PROVISION_MARKER:-/run/construct/provisioning}"
  mkdir -p "$(dirname "${_PROVISION_MARKER}")" 2>/dev/null || true
  printf '%s\n' "$$" >"${_PROVISION_MARKER}" 2>/dev/null || true
  if [[ "${CHECKOUT_PROJECTS:-false}" == "true" ]]; then
    # A credential the host verified for this run is consulted FIRST through a one-shot
    # file; the VM's own (restored) store comes after it, asked only (never written:
    # git offers a credential that worked to every helper to store). Hosts skipped at the prompt stay
    # skipped (GIT_CLONE_SKIP_HOSTS_B64 reaches checkout-projects.sh through the environment).
    _deferred_creds=""
    if [[ -n "${GIT_CLONE_CREDENTIALS_B64:-}" ]]; then
      _deferred_creds="${_PROVISION_LOG_DIR}/clone-credentials"
      ( umask 077; printf '%s' "${GIT_CLONE_CREDENTIALS_B64}" | base64 -d >"${_deferred_creds}" 2>/dev/null ) || _deferred_creds=""
    fi
    if [[ -n "${_deferred_creds}" && -s "${_deferred_creds}" ]]; then
      run_step optional "Checking out project repos" \
        env GIT_CONFIG_COUNT=3 \
        GIT_CONFIG_KEY_0=credential.helper GIT_CONFIG_VALUE_0= \
        GIT_CONFIG_KEY_1=credential.helper GIT_CONFIG_VALUE_1="store --file=${_deferred_creds}" \
        GIT_CONFIG_KEY_2=credential.helper GIT_CONFIG_VALUE_2='!f() { if [ "$1" = get ]; then git credential-store get; fi; }; f' \
        bash "${REPO_DIR}/bin/checkout-projects.sh"
      rm -f "${_deferred_creds}" || true
    else
      run_step optional "Checking out project repos" bash "${REPO_DIR}/bin/checkout-projects.sh"
    fi
  fi
  run_step optional "Running project provisioning commands" \
    env AGENT_HOME="${AGENT_HOME:-/opt/construct}" bash "${REPO_DIR}/bin/run-provision-commands.sh"
  _finish_provision 0
fi

# From here on every exit schedules the resume of recorded T3 threads (_finish_provision).
# A reinstall that restores a saved config does that in its project-commands phase instead.
if [[ "${DEFER_PROJECT_COMMANDS:-false}" != "true" ]]; then
  _T3_RESUME_ARM=true
fi

# Create the persistent log directory and clean any logs from a previous run.
# Only the current run's failure logs are kept; successful steps write nothing.
mkdir -p "${_PERSISTENT_LOG_DIR}"
rm -f "${_PERSISTENT_LOG_DIR}/"*.log 2>/dev/null || true

# "Provisioning is running" marker for the guest activity heartbeat (§4.7): a
# provision must keep a remote VM alive even with nobody connected. It carries
# this run's PID so a run killed mid-flight (dropped SSH, hard reset) cannot pin
# the VM as busy forever, and it lives on tmpfs so a reboot clears it. Silent by
# design -- the default path's output stays byte-identical.
_PROVISION_MARKER="${_PROVISION_MARKER:-/run/construct/provisioning}"
mkdir -p "$(dirname "${_PROVISION_MARKER}")" 2>/dev/null || true
printf '%s\n' "$$" >"${_PROVISION_MARKER}" 2>/dev/null || true

# Configuration, all overridable via the environment.
AGENT_NAME="${AGENT_NAME:-$(hostname)-agent}"
PROJECTS="${PROJECTS:-default}"
SSH_USER="${SSH_USER:-${SUDO_USER:-agent}}"
AI_TOOLS="${AI_TOOLS:-opencode,claude-code,codex}"
# Project profiles may declare hostPackages; they are installed by default. The switch
# is an opt-out, not a sandbox: provisionCommands already run as root and can apt-get.
ALLOW_HOST_PACKAGES="${ALLOW_HOST_PACKAGES:-true}"
# Where project repos are checked out. Defaults to /root/repos because the
# VS Code Remote-SSH / agent connection uses root.
WORKSPACE_ROOT="${WORKSPACE_ROOT:-/root/repos}"
# User that Claude Code (CLI + VS Code extension) is configured for. Defaults to
# root because the VS Code Remote-SSH connection logs in as root.
CLAUDE_USER="${CLAUDE_USER:-root}"
SETUP_ROOT_SSH_KEY="${SETUP_ROOT_SSH_KEY:-true}"
# Install the runtimes (node/python/dotnet) declared by the selected projects.
INSTALL_SDKS="${INSTALL_SDKS:-true}"
CHECKOUT_PROJECTS="${CHECKOUT_PROJECTS:-false}"
START_SERVICE="${START_SERVICE:-true}"
# Always install the VS Code CLI ("VS Code Server") so VS Code Remote-SSH works
# out of the box. Opt out with VSCODE_SERVER=false.
VSCODE_SERVER="${VSCODE_SERVER:-true}"
# Autostart `code serve-web` (browser VS Code over HTTP, gated by a connection
# token; bound to 0.0.0.0). On by default; set VSCODE_SERVE_WEB=false to skip.
VSCODE_SERVE_WEB="${VSCODE_SERVE_WEB:-true}"
# Set up + register a `code tunnel` only when SELECTED -- via this env/param or a
# VSCODE_TUNNEL=true line in an existing config.env. Precedence: explicit env/param
# > saved config value > default (false). (The install script still redeploys the
# tunnel SERVICE unconditionally when a prior deployment/registration exists, so a
# registered VM keeps autostarting the tunnel even without the flag.)
_vscode_tunnel_saved=""
if [[ -f "${CONFIG_FILE}" ]]; then
  _vscode_tunnel_saved="$(sed -n 's/^VSCODE_TUNNEL=//p' "${CONFIG_FILE}" | head -1 || true)"
fi
VSCODE_TUNNEL="${VSCODE_TUNNEL:-${_vscode_tunnel_saved:-false}}"
# Docker registry mirrors, merged into /etc/docker/daemon.json by bootstrap.sh (Docker
# Hub can be blocked by a company network; a mirror is tried first, the Hub stays the
# fallback). Precedence: explicit env/param > saved config value > the bootstrap default
# (mirror.gcr.io). "none" leaves Docker alone.
_docker_mirrors_saved=""
if [[ -f "${CONFIG_FILE}" ]]; then
  _docker_mirrors_saved="$(sed -n 's/^DOCKER_REGISTRY_MIRRORS=//p' "${CONFIG_FILE}" | head -1 || true)"
  _docker_mirrors_saved="${_docker_mirrors_saved#\'}"; _docker_mirrors_saved="${_docker_mirrors_saved%\'}"
fi
DOCKER_REGISTRY_MIRRORS="${DOCKER_REGISTRY_MIRRORS:-${_docker_mirrors_saved:-}}"
# Patch the Claude Code VS Code extension so it streams partial assistant messages
# over Remote-SSH (the stock build disables that on remote, so the chat panel looks
# frozen until each turn finishes generating). On by default; CLAUDE_PARTIAL_STREAMING=false
# keeps the stock behaviour. Forwarded to install-vscode.sh, which applies the patch.
CLAUDE_PARTIAL_STREAMING="${CLAUDE_PARTIAL_STREAMING:-true}"
# Patch the Claude Code extension for microphone passthrough (recorder shim + chat-mic
# gate) when the saved preference is on, so the mic button survives a reprovision.
# Off by default (opt-in); MIC_PASSTHROUGH=false reverts to stock. Forwarded to
# install-vscode.sh, which applies the patch.
MIC_PASSTHROUGH="${MIC_PASSTHROUGH:-false}"
# Opt-in T3 Code web GUI (the `t3` npm package; service t3code-serve). Disabled by
# default. Precedence: explicit env/param > saved config value > default (false) --
# the host passes an EMPTY value when it doesn't know the preference, so a plain
# console reprovision keeps a previously enabled T3 Code instead of disabling it.
_t3code_saved=""
if [[ -f "${CONFIG_FILE}" ]]; then
  _t3code_saved="$(sed -n 's/^T3CODE=//p' "${CONFIG_FILE}" | head -1 || true)"
fi
T3CODE="${T3CODE:-${_t3code_saved:-false}}"
[[ "${T3CODE}" == "true" ]] || T3CODE=false
# T3 Code install channel: "stable" (npm @latest) or "nightly" (npm @nightly).
# Same keep-saved semantics: empty keeps the VM's saved channel, so a console
# reprovision never flips a nightly user back to stable.
_t3code_channel_saved=""
if [[ -f "${CONFIG_FILE}" ]]; then
  _t3code_channel_saved="$(sed -n 's/^T3CODE_CHANNEL=//p' "${CONFIG_FILE}" | head -1 || true)"
fi
T3CODE_CHANNEL="${T3CODE_CHANNEL:-${_t3code_channel_saved:-stable}}"
[[ "${T3CODE_CHANNEL}" == "nightly" ]] || T3CODE_CHANNEL=stable
_t3code_build_source_saved=""
if [[ -f "${CONFIG_FILE}" ]]; then
  _t3code_build_source_saved="$(sed -n 's/^T3CODE_BUILD_SOURCE=//p' "${CONFIG_FILE}" | head -1 || true)"
fi
T3CODE_BUILD_SOURCE="${T3CODE_BUILD_SOURCE:-${_t3code_build_source_saved:-prebuilt}}"
case "${T3CODE_BUILD_SOURCE}" in prebuilt|local) ;; *) echo "Invalid T3CODE_BUILD_SOURCE" >&2; exit 1 ;; esac
# Serve the T3 web GUI over HTTPS (nginx in the VM, locally trusted certificate;
# bin/setup-t3-https.sh). On by default whenever T3 Code is enabled -- a browser
# only exposes getUserMedia() on a secure origin, so client-side microphone
# capture in T3 depends on it. Same keep-saved semantics as T3CODE_CHANNEL:
# empty keeps the VM's saved value, first-time default true.
_t3code_https_saved=""
if [[ -f "${CONFIG_FILE}" ]]; then
  _t3code_https_saved="$(sed -n 's/^T3CODE_HTTPS=//p' "${CONFIG_FILE}" | head -1 || true)"
fi
T3CODE_HTTPS="${T3CODE_HTTPS:-${_t3code_https_saved:-true}}"
[[ "${T3CODE_HTTPS}" == "false" ]] || T3CODE_HTTPS=true
# Opt-in Construct integration, voice input and OpenCode monitoring.
# shellcheck disable=SC1091
. "$(dirname "${BASH_SOURCE[0]}")/t3code-patched.sh"
T3CODE_PATCHED="$(resolve_t3code_patched "${CONFIG_FILE}")"
[[ "${T3CODE_PATCHED}" == "true" ]] || T3CODE_PATCHED=false
# Per-VM opt-in, retained across reprovision; read by the patched server per request.
_t3_auto_saved="$(sed -n 's/^T3CODE_AUTO_APPROVE=//p' "${CONFIG_FILE}" 2>/dev/null | head -1 || true)"
T3CODE_AUTO_APPROVE="${T3CODE_AUTO_APPROVE:-${_t3_auto_saved:-false}}"
[[ "${T3CODE_AUTO_APPROVE}" == "true" ]] || T3CODE_AUTO_APPROVE=false
# Optional dependency-free OpenCode background watcher plugin. Separate from
# the T3 patch set: this controls whether OpenCode itself exposes the
# background/background_output/background_kill tools. Empty input keeps the
# VM's saved preference across a console reprovision.
_opencode_background_saved=""
if [[ -f "${CONFIG_FILE}" ]]; then
  _opencode_background_saved="$(sed -n 's/^OPENCODE_BACKGROUND_WATCHER=//p' "${CONFIG_FILE}" | head -1 || true)"
fi
OPENCODE_BACKGROUND_WATCHER="${OPENCODE_BACKGROUND_WATCHER:-${_opencode_background_saved:-false}}"
[[ "${OPENCODE_BACKGROUND_WATCHER}" == "true" ]] || OPENCODE_BACKGROUND_WATCHER=false

# >>> SWAP_SIZE_GB resolution (cut out and run by test/setup-swap.test.sh)
# Size of the guest's swap file in GiB (bin/setup-swap.sh): auto (half the RAM, at
# most 8), 0 (none) or a whole number. Empty input keeps the VM's saved choice.
_swap_size_saved=""
if [[ -f "${CONFIG_FILE}" ]]; then
  _swap_size_saved="$(sed -n 's/^SWAP_SIZE_GB=//p' "${CONFIG_FILE}" | head -1 || true)"
fi
SWAP_SIZE_GB="${SWAP_SIZE_GB:-${_swap_size_saved:-auto}}"
# <<< SWAP_SIZE_GB resolution

# Days of Claude and Codex chat history the VM's config backups keep
# (bin/export-config.sh reads it from config.env); 0 keeps all of it. Empty input
# keeps the VM's saved choice; anything but a whole number is ignored.
_history_retention_saved=""
if [[ -f "${CONFIG_FILE}" ]]; then
  _history_retention_saved="$(sed -n 's/^HISTORY_RETENTION_DAYS=//p' "${CONFIG_FILE}" | head -1 || true)"
fi
[[ "${_history_retention_saved}" =~ ^[0-9]{1,9}$ ]] || _history_retention_saved=""
[[ "${HISTORY_RETENTION_DAYS:-}" =~ ^[0-9]{1,9}$ ]] || HISTORY_RETENTION_DAYS=""
HISTORY_RETENTION_DAYS="${HISTORY_RETENTION_DAYS:-${_history_retention_saved}}"

# Optional global git identity to set on the VM. Passed base64-encoded (see
# Provision-AgentVM.ps1) so names/emails with spaces or apostrophes survive the
# SSH/shell layers untouched. Empty when not supplied -- left unchanged on the VM.
GIT_USER_NAME=""
GIT_USER_EMAIL=""
if [[ -n "${GIT_USER_NAME_B64:-}" ]]; then
  GIT_USER_NAME="$(printf '%s' "${GIT_USER_NAME_B64}" | base64 -d 2>/dev/null || true)"
fi
if [[ -n "${GIT_USER_EMAIL_B64:-}" ]]; then
  GIT_USER_EMAIL="$(printf '%s' "${GIT_USER_EMAIL_B64}" | base64 -d 2>/dev/null || true)"
fi
# Whether to enable git's plaintext credential store (credential.helper store) so
# pushes/pulls don't re-prompt. "true"/"false"/"" (empty = leave unchanged).
GIT_CREDENTIAL_STORE="${GIT_CREDENTIAL_STORE:-}"
# Optional git credentials for cloning private project repos, base64-encoded
# newline-separated `https://user:token@host` lines (see Provision-AgentVM.ps1 /
# Auto-Install.ps1). Used only for the checkout below; persisted into the users'
# ~/.git-credentials only when GIT_CREDENTIAL_STORE=true.
GIT_CLONE_CREDENTIALS=""
if [[ -n "${GIT_CLONE_CREDENTIALS_B64:-}" ]]; then
  GIT_CLONE_CREDENTIALS="$(printf '%s' "${GIT_CLONE_CREDENTIALS_B64}" | base64 -d 2>/dev/null || true)"
fi

# External host/port: the client-reachable identity of this VM (B2 interface
# contract). Precedence: explicit non-empty env value > value saved in config.env
# > built-in default. Empty env value means "keep the VM's saved choice", matching
# the VSCODE_TUNNEL idiom used throughout this file.
# Undo config-set.sh's rendering: values outside its safe set are written as
# '...' with embedded apostrophes as '\'' -- the sed reader must decode that or a
# reprovision would carry the quote characters into the value.
_cfg_unquote() {
  local v="$1"
  if [[ ${#v} -ge 2 && "${v}" == \'*\' ]]; then
    v="${v:1:${#v}-2}"
    v="${v//\'\\\'\'/\'}"
  fi
  printf '%s' "${v}"
}
_external_host_saved=""
if [[ -f "${CONFIG_FILE}" ]]; then
  _external_host_saved="$(_cfg_unquote "$(sed -n 's/^CONSTRUCT_EXTERNAL_HOST=//p' "${CONFIG_FILE}" | head -1 || true)")"
fi
CONSTRUCT_EXTERNAL_HOST="${CONSTRUCT_EXTERNAL_HOST:-${_external_host_saved:-}}"

_external_ssh_port_saved=""
if [[ -f "${CONFIG_FILE}" ]]; then
  _external_ssh_port_saved="$(_cfg_unquote "$(sed -n 's/^CONSTRUCT_EXTERNAL_SSH_PORT=//p' "${CONFIG_FILE}" | head -1 || true)")"
fi
CONSTRUCT_EXTERNAL_SSH_PORT="${CONSTRUCT_EXTERNAL_SSH_PORT:-${_external_ssh_port_saved:-22}}"

# Host service (B8 interface contract): the constructd instance this VM belongs
# to, if any. Empty -- the default, and every local Hyper-V install -- means
# "there is no service": `construct expose` uses the guest spool and no heartbeat
# timer is installed. Same three-level precedence as the keys above.
_service_url_saved=""
_instance_name_saved=""
_idle_interval_saved=""
_usage_interval_saved=""
_usage_enabled_saved=""
if [[ -f "${CONFIG_FILE}" ]]; then
  _service_url_saved="$(_cfg_unquote "$(sed -n 's/^CONSTRUCT_SERVICE_URL=//p' "${CONFIG_FILE}" | head -1 || true)")"
  _instance_name_saved="$(_cfg_unquote "$(sed -n 's/^CONSTRUCT_INSTANCE_NAME=//p' "${CONFIG_FILE}" | head -1 || true)")"
  _idle_interval_saved="$(_cfg_unquote "$(sed -n 's/^CONSTRUCT_IDLE_REPORT_INTERVAL_SEC=//p' "${CONFIG_FILE}" | head -1 || true)")"
  _usage_interval_saved="$(_cfg_unquote "$(sed -n 's/^CONSTRUCT_USAGE_REPORT_INTERVAL_MIN=//p' "${CONFIG_FILE}" | head -1 || true)")"
  _usage_enabled_saved="$(_cfg_unquote "$(sed -n 's/^CONSTRUCT_USAGE_REPORT_ENABLED=//p' "${CONFIG_FILE}" | head -1 || true)")"
fi
CONSTRUCT_SERVICE_URL="${CONSTRUCT_SERVICE_URL:-${_service_url_saved:-}}"
CONSTRUCT_INSTANCE_NAME="${CONSTRUCT_INSTANCE_NAME:-${_instance_name_saved:-$(hostname 2>/dev/null | tr '[:upper:]' '[:lower:]' || echo vm)}}"
CONSTRUCT_IDLE_REPORT_INTERVAL_SEC="${CONSTRUCT_IDLE_REPORT_INTERVAL_SEC:-${_idle_interval_saved:-60}}"
CONSTRUCT_USAGE_REPORT_INTERVAL_MIN="${CONSTRUCT_USAGE_REPORT_INTERVAL_MIN:-${_usage_interval_saved:-15}}"
CONSTRUCT_USAGE_REPORT_ENABLED="${CONSTRUCT_USAGE_REPORT_ENABLED:-${_usage_enabled_saved:-true}}"
if ! [[ "${CONSTRUCT_USAGE_REPORT_INTERVAL_MIN}" =~ ^[0-9]{1,4}$ ]] || (( 10#${CONSTRUCT_USAGE_REPORT_INTERVAL_MIN} < 5 )); then
  CONSTRUCT_USAGE_REPORT_INTERVAL_MIN=15
fi
# Positive and bounded, not just numeric: systemd treats OnUnitActiveSec=0 as a
# DISABLED timer, so a stray 0 here would silently stop a service-managed VM from
# ever reporting -- and a VM that never reports gets saved as idle. Anything
# unusable falls back to the default. (Same bounds as construct-idle-report.sh.)
if ! [[ "${CONSTRUCT_IDLE_REPORT_INTERVAL_SEC}" =~ ^[0-9]+$ ]] \
  || (( CONSTRUCT_IDLE_REPORT_INTERVAL_SEC < 5 || CONSTRUCT_IDLE_REPORT_INTERVAL_SEC > 3600 )); then
  CONSTRUCT_IDLE_REPORT_INTERVAL_SEC=60
fi

# The web-service ports a SERVICE-MANAGED VM asks the host to forward (plan section
# 4.12). Same three-level precedence as everything above; the defaults are
# bin/install-ai-tools.sh's, which owns these ports -- and they have to agree, because
# on a FIRST provision config.env does not carry them yet. Nothing here is written back
# or printed, so a local install is untouched.
_opencode_port_saved=""
_t3code_port_saved=""
_t3code_https_port_saved=""
if [[ -f "${CONFIG_FILE}" ]]; then
  _opencode_port_saved="$(_cfg_unquote "$(sed -n 's/^OPENCODE_PORT=//p' "${CONFIG_FILE}" | head -1 || true)")"
  _t3code_port_saved="$(_cfg_unquote "$(sed -n 's/^T3CODE_PORT=//p' "${CONFIG_FILE}" | head -1 || true)")"
  _t3code_https_port_saved="$(_cfg_unquote "$(sed -n 's/^T3CODE_HTTPS_PORT=//p' "${CONFIG_FILE}" | head -1 || true)")"
fi
OPENCODE_PORT="${OPENCODE_PORT:-${_opencode_port_saved:-4096}}"
T3CODE_PORT="${T3CODE_PORT:-${_t3code_port_saved:-5177}}"
T3CODE_HTTPS_PORT="${T3CODE_HTTPS_PORT:-${_t3code_https_port_saved:-5178}}"
[[ "${OPENCODE_PORT}" =~ ^[0-9]+$ ]] && (( OPENCODE_PORT >= 1 && OPENCODE_PORT <= 65535 )) || OPENCODE_PORT=4096
[[ "${T3CODE_PORT}" =~ ^[0-9]+$ ]] && (( T3CODE_PORT >= 1 && T3CODE_PORT <= 65535 )) || T3CODE_PORT=5177
[[ "${T3CODE_HTTPS_PORT}" =~ ^[0-9]+$ ]] && (( T3CODE_HTTPS_PORT >= 1 && T3CODE_HTTPS_PORT <= 65535 )) || T3CODE_HTTPS_PORT=5178

# Belt and braces for GENERIC install media (plan section 4.10). A VM installed from
# the pre-built ISO boots as 'construct-seed' and adopts the name the hypervisor gave
# it at first boot. If that never happened -- no KVP daemon on this generation of VM,
# a hypervisor with no such channel -- the VM is unreachable as <name>.mshome.net,
# because the switch's DNS publishes the guest's OWN hostname. Provisioning knows the
# name the host asked for, so it fixes it here.
#
# Everything else is untouched: the guard is the placeholder hostname, which only
# generic media ever has.
SEED_PLACEHOLDER_HOSTNAME="construct-seed"

adopt_seed_hostname() {
  # adopt_seed_hostname <current hostname> <wanted name>
  # Returns 1 (and changes nothing) when this is not a seed VM or the name is unusable.
  local current="$1" wanted="$2"
  local etc="${PROVISION_ETC_DIR:-/etc}"   # overridden by test/provision-hostname.test.sh

  [[ "${current}" == "${SEED_PLACEHOLDER_HOSTNAME}" ]] || return 1

  wanted="$(printf '%s' "${wanted}" | tr '[:upper:]' '[:lower:]')"
  [[ -n "${wanted}" && "${wanted}" != "${SEED_PLACEHOLDER_HOSTNAME}" ]] || return 1
  # A DNS label: it is what the virtual switch's DNS will publish.
  [[ "${wanted}" =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$ ]] || return 1

  if ! hostnamectl set-hostname "${wanted}" 2>/dev/null; then
    printf '%s\n' "${wanted}" >"${etc}/hostname" || return 1
    hostname "${wanted}" 2>/dev/null || true
  fi

  # 127.0.1.1 is how Debian/Ubuntu resolve the machine's own name; a stale entry
  # there makes every self-lookup (sudo included) wait for a timeout.
  if grep -q '^127\.0\.1\.1' "${etc}/hosts" 2>/dev/null; then
    sed -i "s/^127\.0\.1\.1.*/127.0.1.1\t${wanted}/" "${etc}/hosts"
  else
    printf '127.0.1.1\t%s\n' "${wanted}" >>"${etc}/hosts"
  fi

  printf '%s' "${wanted}"
}

step "provision.sh starting (non-interactive)"
note "    AGENT_NAME=${AGENT_NAME}"
note "    PROJECTS=${PROJECTS}"
note "    SSH_USER=${SSH_USER}"
note "    AI_TOOLS=${AI_TOOLS}"
note "    CLAUDE_USER=${CLAUDE_USER}"
note "    VSCODE_SERVER=${VSCODE_SERVER}"
note "    VSCODE_SERVE_WEB=${VSCODE_SERVE_WEB}"
note "    VSCODE_TUNNEL=${VSCODE_TUNNEL}"
note "    DOCKER_REGISTRY_MIRRORS=${DOCKER_REGISTRY_MIRRORS:-(default: https://mirror.gcr.io)}"
note "    CLAUDE_PARTIAL_STREAMING=${CLAUDE_PARTIAL_STREAMING}"
note "    MIC_PASSTHROUGH=${MIC_PASSTHROUGH}"
note "    T3CODE=${T3CODE}"
note "    T3CODE_CHANNEL=${T3CODE_CHANNEL}"
note "    T3CODE_BUILD_SOURCE=${T3CODE_BUILD_SOURCE}"
note "    T3CODE_HTTPS=${T3CODE_HTTPS}"
note "    T3CODE_PATCHED=${T3CODE_PATCHED}"
note "    OPENCODE_BACKGROUND_WATCHER=${OPENCODE_BACKGROUND_WATCHER}"
note "    SWAP_SIZE_GB=${SWAP_SIZE_GB}"
note "    HISTORY_RETENTION_DAYS=${HISTORY_RETENTION_DAYS:-30}"
note "    SMB_SHARE=${SMB_SHARE:-(saved/default)}"
# Only mention the external identity when it carries information, so a default
# install's provisioning log is unchanged.
if [[ -n "${CONSTRUCT_EXTERNAL_HOST}" || "${CONSTRUCT_EXTERNAL_SSH_PORT}" != "22" ]]; then
  note "    CONSTRUCT_EXTERNAL_HOST=${CONSTRUCT_EXTERNAL_HOST:-(empty=auto hostname.mshome.net)}"
  note "    CONSTRUCT_EXTERNAL_SSH_PORT=${CONSTRUCT_EXTERNAL_SSH_PORT}"
fi
# Same rule for the host service: nothing new is printed on a local install.
if [[ -n "${CONSTRUCT_SERVICE_URL}" ]]; then
  note "    CONSTRUCT_SERVICE_URL=${CONSTRUCT_SERVICE_URL}"
  note "    CONSTRUCT_INSTANCE_NAME=${CONSTRUCT_INSTANCE_NAME}"
fi

# Silent on every VM whose hostname is its own -- which is every VM not installed
# from generic media whose first-boot adoption failed.
_current_hostname="$(hostname 2>/dev/null || true)"
if [[ "${_current_hostname}" == "${SEED_PLACEHOLDER_HOSTNAME}" ]]; then
  step "Adopting this VM's name (it still carries the install media's placeholder)"
  _adopted_hostname="$(adopt_seed_hostname "${_current_hostname}" "${CONSTRUCT_INSTANCE_NAME}" || true)"
  if [[ -n "${_adopted_hostname}" ]]; then
    ok "hostname ${SEED_PLACEHOLDER_HOSTNAME} -> ${_adopted_hostname}"
  else
    warn "hostname is still ${SEED_PLACEHOLDER_HOSTNAME}: '${CONSTRUCT_INSTANCE_NAME}' cannot be used as one"
  fi
fi

# Free space FIRST: on a full disk every later step fails in its own confusing
# way (see the _disk_verdict block above), so a crisp stop beats a long summary
# of unrelated-looking errors. Critical, with ALLOW_LOW_DISK=true as the escape
# hatch for "I know, provision anyway".
run_step critical "Checking free disk space" check_disk_space

# Record the T3 Code threads that are busy (a turn running, or background agents or
# watchers alive) before any step below restarts the T3 server, which would end
# their turns and kill what they run in the background. _finish_provision hands the
# record to construct-t3-resume.service, which tells each interrupted thread what
# happened. Only when T3 is running, so other provisions print nothing new.
if systemctl is-active --quiet t3code-serve 2>/dev/null; then
  run_step optional "Recording busy T3 Code threads" \
    python3 -I "${REPO_DIR}/bin/construct-t3-resume.py" snapshot --reason reprovision
fi

# A zip upload does not preserve Unix exec bits, so make the repo scripts
# executable before anything tries to run them.
chmod +x "${REPO_DIR}/bootstrap.sh" "${REPO_DIR}/bin/"*.sh 2>/dev/null || true

# Grant the SSH/seed user passwordless sudo. Provisioning -- and especially
# RE-provisioning -- runs its privileged steps over SSH as this user via
# `sudo -S` fed the seed login password. If that login password was later
# changed (the optional custom agent password applied at the end of the first
# run), the seed password stops working and every sudo step fails. A NOPASSWD
# drop-in makes provisioning depend on the bootstrap/root key alone and never on
# the login password -- matching the sandbox's "unattended root, no prompts"
# design. Validated with visudo before install so a bad file can't lock sudo.
configure_passwordless_sudo() {
  local sudoers_tmp
  sudoers_tmp="$(mktemp)" || return
  printf '%s ALL=(ALL) NOPASSWD:ALL\n' "${SSH_USER}" >"${sudoers_tmp}" || return
  chmod 0440 "${sudoers_tmp}" || return
  if visudo -cf "${sudoers_tmp}" >/dev/null 2>&1; then
    install -m 0440 "${sudoers_tmp}" "/etc/sudoers.d/90-construct-${SSH_USER}" || { rm -f "${sudoers_tmp}"; return 1; }
    ok "passwordless sudo configured for ${SSH_USER}"
  else
    rm -f "${sudoers_tmp}"
    printf 'sudoers drop-in failed validation; leaving sudo unchanged\n'
    return 1
  fi
  rm -f "${sudoers_tmp}" || return
}
run_step optional "Granting ${SSH_USER} passwordless sudo" configure_passwordless_sudo

# Heal a config.env poisoned by a pre-fix run that wrote an unquoted git name
# with a space (e.g. GIT_USER_NAME=Jane Doe), which makes every later
# `. config.env` abort with exit 127 -- including bootstrap.sh's login-banner
# step, before we'd ever rewrite the file. We no longer store git identity in
# config.env (it's set via `git config --global` below), so just drop any legacy
# GIT_USER_* lines before anything sources the file.
if [[ -f "${CONFIG_FILE}" ]]; then
  sed -i -E '/^GIT_USER_(NAME|EMAIL)=/d' "${CONFIG_FILE}" || true
fi

# 1. Base host setup: packages, Docker, dirs, default config, systemd units.
#    Forced non-interactive so it never launches the ui-setup workflow.
#    Pass SSH_USER explicitly so bootstrap.sh derives its TARGET_USER (docker
#    group, /opt/construct ownership) from the seed user rather than SUDO_USER --
#    provisioning may run directly as root (the re-provision root-key fast path),
#    where SUDO_USER is unset and would otherwise flip TARGET_USER to root.
run_step critical "Running core host bootstrap" \
  env SSH_USER="${SSH_USER}" CONSTRUCT_NONINTERACTIVE=true CONSTRUCT_SKIP_RUNTIME_GENERATION=true \
  DOCKER_REGISTRY_MIRRORS="${DOCKER_REGISTRY_MIRRORS}" \
  bash "${REPO_DIR}/bootstrap.sh"

# 2. Apply configuration to /etc/construct/config.env (idempotent merge that
#    preserves any other keys bootstrap wrote).
cfg() { bash "${REPO_DIR}/bin/config-set.sh" "${CONFIG_FILE}" "$1" "$2"; }
write_configuration() {
  cfg AGENT_NAME "${AGENT_NAME}" || return
  cfg PROJECTS "${PROJECTS}" || return
  cfg SSH_USER "${SSH_USER}" || return
  cfg AI_TOOLS "${AI_TOOLS}" || return
  cfg ALLOW_HOST_PACKAGES "${ALLOW_HOST_PACKAGES}" || return
  cfg WORKSPACE_ROOT "${WORKSPACE_ROOT}" || return
  cfg VSCODE_SERVER "${VSCODE_SERVER}" || return
  cfg VSCODE_SERVE_WEB "${VSCODE_SERVE_WEB}" || return
  cfg VSCODE_TUNNEL "${VSCODE_TUNNEL}" || return
  cfg DOCKER_REGISTRY_MIRRORS "${DOCKER_REGISTRY_MIRRORS}" || return
  cfg CLAUDE_PARTIAL_STREAMING "${CLAUDE_PARTIAL_STREAMING}" || return
  cfg MIC_PASSTHROUGH "${MIC_PASSTHROUGH}" || return
  cfg T3CODE "${T3CODE}" || return
  cfg T3CODE_CHANNEL "${T3CODE_CHANNEL}" || return
  cfg T3CODE_BUILD_SOURCE "${T3CODE_BUILD_SOURCE}" || return
  # Only carries information once T3 Code is in play (or a preference was saved
  # earlier), so a VM that never opted in keeps its config.env byte-identical.
  if [[ "${T3CODE}" == "true" || -n "${_t3code_https_saved:-}" ]]; then
    cfg T3CODE_HTTPS "${T3CODE_HTTPS}" || return
  fi
  cfg T3CODE_PATCHED "${T3CODE_PATCHED}" || return
  cfg T3CODE_AUTO_APPROVE "${T3CODE_AUTO_APPROVE}" || return
  # The address the user reaches T3 Code at through their own proxy: only when the
  # host states it (set, or empty to remove it); otherwise the saved one stays.
  # `construct config` checks the value again, so nothing else reaches config.env.
  if [[ -n "${T3CODE_PROXY_URL+x}" ]]; then
    if [[ -n "${T3CODE_PROXY_URL}" ]]; then
      CONFIG_FILE="${CONFIG_FILE}" CONSTRUCT_REPO_DIR="${REPO_DIR}" \
        bash "${REPO_DIR}/bin/construct-config.sh" set t3-proxy-url "${T3CODE_PROXY_URL}" >/dev/null || return
    else
      sed -i '/^T3CODE_PROXY_URL=/d' "${CONFIG_FILE}" || return
    fi
  fi
  sed -i '/^T3CODE_LIMIT_RESUME=/d' "${CONFIG_FILE}" || return
  cfg OPENCODE_BACKGROUND_WATCHER "${OPENCODE_BACKGROUND_WATCHER}" || return
  # Only when it says something, so a default install's config.env stays as it was.
  if [[ -n "${_swap_size_saved}" || "${SWAP_SIZE_GB}" != "auto" ]]; then
    cfg SWAP_SIZE_GB "${SWAP_SIZE_GB}" || return
  fi
  # Only once chosen, so a default install's config.env stays as it was.
  if [[ -n "${HISTORY_RETENTION_DAYS}" ]]; then
    cfg HISTORY_RETENTION_DAYS "${HISTORY_RETENTION_DAYS}" || return
  fi
  # Persist the external identity only when it carries information (a non-empty
  # host; a non-default or previously saved port), so a default install's
  # config.env stays byte-identical.
  if [[ -n "${CONSTRUCT_EXTERNAL_HOST}" ]]; then
    cfg CONSTRUCT_EXTERNAL_HOST "${CONSTRUCT_EXTERNAL_HOST}" || return
  fi
  if [[ -n "${_external_ssh_port_saved}" || "${CONSTRUCT_EXTERNAL_SSH_PORT}" != "22" ]]; then
    cfg CONSTRUCT_EXTERNAL_SSH_PORT "${CONSTRUCT_EXTERNAL_SSH_PORT}" || return
  fi
  # Host-service identity: written only for a service-managed VM, so a local
  # install's config.env stays byte-identical (empty = "there is no service").
  if [[ -n "${CONSTRUCT_SERVICE_URL}" ]]; then
    cfg CONSTRUCT_SERVICE_URL "${CONSTRUCT_SERVICE_URL}" || return
    # The service's certificate (PEM, base64 from the provisioner): what construct expose
    # and the idle heartbeat verify the self-signed service with. Written 0644 (public
    # material) and recorded as CONSTRUCT_SERVICE_CA_FILE; absent env = keep what is saved.
    if [[ -n "${CONSTRUCT_SERVICE_CA_B64:-}" ]]; then
      if printf '%s' "${CONSTRUCT_SERVICE_CA_B64}" | base64 -d > /etc/construct/service-ca.pem.tmp 2>/dev/null \
         && grep -q 'BEGIN CERTIFICATE' /etc/construct/service-ca.pem.tmp; then
        chmod 0644 /etc/construct/service-ca.pem.tmp
        mv -f /etc/construct/service-ca.pem.tmp /etc/construct/service-ca.pem
        cfg CONSTRUCT_SERVICE_CA_FILE /etc/construct/service-ca.pem || return
      else
        rm -f /etc/construct/service-ca.pem.tmp
        warn "CONSTRUCT_SERVICE_CA_B64 did not decode to a PEM certificate; the service certificate was not updated"
      fi
    fi
    cfg CONSTRUCT_INSTANCE_NAME "${CONSTRUCT_INSTANCE_NAME}" || return
  fi
  if [[ -n "${_idle_interval_saved}" || "${CONSTRUCT_IDLE_REPORT_INTERVAL_SEC}" != "60" ]]; then
    cfg CONSTRUCT_IDLE_REPORT_INTERVAL_SEC "${CONSTRUCT_IDLE_REPORT_INTERVAL_SEC}" || return
  fi
  install -d -m 0755 "${WORKSPACE_ROOT}"
  if [[ -n "${CONSTRUCT_SERVICE_URL}" || -n "${_usage_interval_saved}" || -n "${_usage_enabled_saved}" ]]; then
    cfg CONSTRUCT_USAGE_REPORT_INTERVAL_MIN "${CONSTRUCT_USAGE_REPORT_INTERVAL_MIN}" || return
    cfg CONSTRUCT_USAGE_REPORT_ENABLED "${CONSTRUCT_USAGE_REPORT_ENABLED}" || return
  fi
}
run_step critical "Writing configuration to ${CONFIG_FILE}" write_configuration

# 2. Solo host name (Hyper-V Default Switch with WSL2 on the PC): Windows' DNS can answer
#    <host>.mshome.net with the unreachable WSL address; the VM's default gateway is the
#    host. Pinned in /etc/hosts before anything below talks to the engine, and refreshed
#    at boot and whenever a link becomes routable (the gateway changes with a Windows
#    restart). See bin/construct-solo-host.sh. Installed only for a *.mshome.net service
#    URL; with any other URL (or none) a unit, hook or pin left earlier is removed.
setup_solo_host() {
  local unit_dir="${CONSTRUCT_SYSTEMD_DIR:-/etc/systemd/system}"
  local bin_dir="${CONSTRUCT_BIN_DIR:-/usr/local/bin}"
  local dispatcher_dir="${CONSTRUCT_NETWORKD_DISPATCHER_DIR:-/etc/networkd-dispatcher/routable.d}"
  local systemctl_bin="${CONSTRUCT_SYSTEMCTL:-systemctl}"
  install -d -m 0755 "${bin_dir}" "${unit_dir}" || return 1
  install -m 0755 "${REPO_DIR}/bin/construct-solo-host.sh" "${bin_dir}/construct-solo-host.sh" || return 1
  install -m 0644 "${REPO_DIR}/systemd/construct-solo-host.service" "${unit_dir}/construct-solo-host.service" || return 1
  if [[ -d "$(dirname "${dispatcher_dir}")" ]]; then
    install -d -m 0755 "${dispatcher_dir}" || return 1
    install -m 0755 "${REPO_DIR}/systemd/networkd-dispatcher/50-construct-solo-host" "${dispatcher_dir}/50-construct-solo-host" || return 1
  fi
  "${systemctl_bin}" daemon-reload || return 1
  "${systemctl_bin}" enable construct-solo-host.service || return 1
  CONFIG_FILE="${CONFIG_FILE}" CONSTRUCT_SERVICE_URL="${CONSTRUCT_SERVICE_URL}" "${bin_dir}/construct-solo-host.sh"
}
retire_solo_host() {
  local unit_dir="${CONSTRUCT_SYSTEMD_DIR:-/etc/systemd/system}"
  local dispatcher_dir="${CONSTRUCT_NETWORKD_DISPATCHER_DIR:-/etc/networkd-dispatcher/routable.d}"
  local systemctl_bin="${CONSTRUCT_SYSTEMCTL:-systemctl}"
  if [[ -e "${unit_dir}/construct-solo-host.service" ]]; then
    "${systemctl_bin}" disable construct-solo-host.service || return 1
    rm -f -- "${unit_dir}/construct-solo-host.service" || return 1
    "${systemctl_bin}" daemon-reload || return 1
  fi
  rm -f -- "${dispatcher_dir}/50-construct-solo-host" || return 1
  # Not an mshome.net URL: the script only removes a "# construct-solo-host" pin.
  CONFIG_FILE="${CONFIG_FILE}" CONSTRUCT_SERVICE_URL="${CONSTRUCT_SERVICE_URL:-none}" bash "${REPO_DIR}/bin/construct-solo-host.sh"
}
solo_url_re='^https://[A-Za-z0-9-]+\.mshome\.net(:[0-9]{1,5})?(/.*)?$'
if [[ "${CONSTRUCT_SERVICE_URL}" =~ ${solo_url_re} ]]; then
  run_step optional "Checking the Solo host's name" setup_solo_host
else
  run_step optional "Removing the Solo host check" retire_solo_host
fi

# Swap file (/swap.img) and zswap, early so the installs below already have it.
# See bin/setup-swap.sh and docs/provisioning.md#swap-file.
run_step optional "Setting up the swap file" bash "${REPO_DIR}/bin/setup-swap.sh" "${SWAP_SIZE_GB}"

# 2a. The VM's scoped service token (plan §2/§4.6): it authorizes ONLY this VM's
#     own port forwards and its activity heartbeat. Passed base64-encoded so it
#     survives the SSH/PowerShell layers untouched (like GIT_USER_NAME_B64), and
#     never echoed, logged or written to config.env -- the step reports only that
#     a token was installed. Runs only when the host supplied one, so a local
#     install's output is unchanged.
write_vm_token() {
  local token_file="${CONSTRUCT_VM_TOKEN_FILE:-/etc/construct/vm-token}" tmp
  # mkdir, not `install -d -m`: /etc/construct already exists (bootstrap.sh) and
  # its mode is not ours to reset.
  mkdir -p "$(dirname "${token_file}")" || return 1
  tmp="${token_file}.tmp.$$"
  # -di, not -d: a value that travelled through PowerShell/SSH can carry CR or
  # stray whitespace, which strict base64 rejects (field-verified in this path).
  if ! ( umask 077; printf '%s' "${CONSTRUCT_VM_TOKEN_B64}" | base64 -di >"${tmp}" ) 2>/dev/null; then
    rm -f "${tmp}"
    warn "  CONSTRUCT_VM_TOKEN_B64 could not be decoded; ${token_file} left unchanged"
    return 1
  fi
  if [[ ! -s "${tmp}" ]]; then
    rm -f "${tmp}"
    warn "  CONSTRUCT_VM_TOKEN_B64 decoded to nothing; ${token_file} left unchanged"
    return 1
  fi
  chmod 0600 "${tmp}" || { rm -f "${tmp}"; return 1; }
  mv -f "${tmp}" "${token_file}" || { rm -f "${tmp}"; return 1; }
  ok "  VM service token installed (${token_file}, 0600)"
}
if [[ -n "${CONSTRUCT_VM_TOKEN_B64:-}" ]]; then
  run_step optional "Installing the VM service token" write_vm_token
fi

# 2c. HOST PORT FORWARDS for this VM's web services (plan section 4.12, "Web ports
#     on remote VMs"). ONLY for a SERVICE-MANAGED VM: on a local Hyper-V install NAT
#     already reaches the VM at its own name and there is no service to allocate
#     anything, so this whole block does not run -- no output, no file, no request.
#
#     The requests go through `construct expose --to host --reuse`, i.e. the same
#     machinery an agent uses, authenticated with this VM's scoped token. --reuse is
#     what makes a reprovision idempotent: the service has no upsert, so without it
#     every run would allocate a second public port for the same VM port.
#
#     The result is a STATUS FILE the host provisioner reads back over SSH -- the only
#     channel that survives the SSH command boundary. One `KEY=<host>:<port>` line per
#     web service (a URL authority, so an IPv6 literal keeps its brackets), or
#     `KEY=denied` when the host service refuses host forwards to this VM's owner.
HOST_FORWARDS_FILE="${CONSTRUCT_HOST_FORWARDS_FILE:-/etc/construct/host-forwards}"

# host:port of a URL, with the scheme's default port spelled out when the URL leaves it
# implicit (a main HTTPS forward on the shared port 443 is https://<vm-name>/), so every
# reader of the status file finds a port after the last colon.
url_authority() {
  local url="$1" scheme authority
  scheme="${url%%://*}"
  authority="${url#*://}"
  authority="${authority%%/*}"
  if [[ "${authority}" == \[*\] || "${authority}" != *:* ]]; then
    case "${scheme}" in
      https) authority="${authority}:443" ;;
      http) authority="${authority}:80" ;;
    esac
  fi
  printf '%s' "${authority}"
}

# The authority (host:port) recorded for one key, or "" -- how this script and
# Provision-AgentVM.ps1 read the same file.
host_forward_authority() {
  local key="$1" value=""
  [[ -f "${HOST_FORWARDS_FILE}" ]] || return 0
  value="$(sed -n "s/^${key}=//p" "${HOST_FORWARDS_FILE}" | head -1 || true)"
  case "${value}" in
    denied|error|"") printf '' ;;
    *) printf '%s' "${value}" ;;
  esac
}

setup_host_forwards() {
  local expose="${REPO_DIR}/bin/construct-expose.sh" lines="" tmp
  local entry key label port url rc authority rest

  # KEY|label|port|https-flags, one per ENABLED web service ('|' because a label may
  # carry a colon). A service that is switched off asks for nothing, so its key is
  # simply absent from the file. Each forward's note names the service and its unit.
  local -a wanted=()
  local -a https_args=() note_args=()
  local https_flags
  case ",${AI_TOOLS}," in
    *,opencode,*) wanted+=("OPENCODE|opencode server|${OPENCODE_PORT}|") ;;
  esac
  if [[ "${T3CODE}" == "true" ]]; then
    # The port a browser must reach: the TLS listener when T3 is served over HTTPS
    # (bin/setup-t3-https.sh), the plain one otherwise. T3 is the VM's main web UI:
    # when the host can publish it with its own trusted certificate
    # (docs/https-forwards.md) it does; otherwise this is a plain host forward.
    if [[ "${T3CODE_HTTPS}" == "false" ]]; then
      wanted+=("T3|T3 Code web GUI|${T3CODE_PORT}|--https-if-available --main --replace-main --upstream-plain")
    else
      wanted+=("T3|T3 Code web GUI (https)|${T3CODE_HTTPS_PORT}|--https-if-available --main --replace-main --upstream-tls")
    fi
  fi

  for entry in ${wanted[@]+"${wanted[@]}"}; do
    IFS='|' read -r key label port https_flags <<<"${entry}"
    https_args=()
    if [[ -n "${https_flags}" ]]; then read -r -a https_args <<<"${https_flags}"; fi
    rc=0
    # stdout is the link and nothing else; the CLI's own diagnostics go to stderr and
    # therefore into the provisioning log the host is streaming.
    case "${key}" in
      OPENCODE) note_args=(--purpose "OpenCode server, set up by Construct provisioning" --source /etc/systemd/system/opencode-serve.service) ;;
      T3) note_args=(--purpose "T3 Code web GUI, set up by Construct provisioning" --source /etc/systemd/system/t3code-serve.service) ;;
      *) note_args=() ;;
    esac
    url="$(CONFIG_FILE="${CONFIG_FILE}" bash "${expose}" "${port}" --to host --reuse --label "${label}" \
      "${note_args[@]}" ${https_args[@]+"${https_args[@]}"})" || rc=$?
    authority=""
    if (( rc == 0 )) && [[ -n "${url}" ]]; then
      authority="$(url_authority "${url}")"
    fi
    if [[ -n "${authority}" ]]; then
      lines="${lines}${key}=${authority}"$'\n'
      # An https:// link from a host forward means the HOST terminates TLS with its own
      # certificate, so the advertised origin is https whatever this VM serves itself.
      if [[ "${url}" == https://* ]]; then lines="${lines}${key}_HTTPS=true"$'\n'; fi
      ok "  ${key}: ${url}"
    elif (( rc == 7 )); then
      # The owner may not have host forwards. Recorded, not guessed at: the host
      # provisioner prints the manual path instead of a URL that cannot work.
      lines="${lines}${key}=denied"$'\n'
      warn "  ${key}: the host service does not allow host forwards for this VM's owner"
    else
      lines="${lines}${key}=error"$'\n'
      warn "  ${key}: no host forward for port ${port} (construct expose exited ${rc})"
    fi
  done

  # Rewritten whole, atomically: a key whose service was switched off must not survive
  # as a stale line the host would then advertise.
  mkdir -p "$(dirname "${HOST_FORWARDS_FILE}")" || return 1
  tmp="${HOST_FORWARDS_FILE}.tmp.$$"
  printf '%s' "${lines}" >"${tmp}" || { rm -f "${tmp}"; return 1; }
  chmod 0644 "${tmp}" || { rm -f "${tmp}"; return 1; }
  mv -f "${tmp}" "${HOST_FORWARDS_FILE}" || { rm -f "${tmp}"; return 1; }
}

if [[ -n "${CONSTRUCT_SERVICE_URL}" ]]; then
  run_step optional "Requesting host port forwards for this VM's web services" setup_host_forwards
else
  # A VM that was service-managed and is not any more must not keep advertising ports
  # nothing forwards. Silent: the default path has no such file and prints nothing.
  rm -f "${HOST_FORWARDS_FILE}"
fi

# The EFFECTIVE forwarded T3 origin (plan section 4.12), recorded for the HOST
# provisioner after T3 has actually been set up. It exists because the allocated forward
# alone is AMBIGUOUS: the forward is requested BEFORE setup-t3-https.sh runs, for the TLS
# port whenever HTTPS is wanted, and every failure path in that script (offline apt,
# openssl, nginx) clears the HTTPS status and the advertised origin while the forward
# stays. "A forward for :5178 and no HTTPS status" therefore means either "HTTPS was off
# and this is a working plain forward" or "HTTPS was wanted and nothing came up" -- and
# guessing http for both would print a URL for a TLS port nothing serves.
#
# T3CODE_PUBLIC_BASE_URL is the unambiguous answer: setup-t3-https.sh writes it ONLY when
# something is really serving that origin (https when the proxy came up, http when HTTPS
# is off and a forwarded port was stated) and clears it on every failure. So the origin is
# recorded as T3_URL, and only when its PORT is the forwarded one -- an origin on the VM's
# own port is not something a client can reach and must not be advertised as if it were.
record_t3_forward_url() {
  local authority origin want_port origin_port lines tmp
  authority="$(host_forward_authority T3)"
  lines="$(grep -v '^T3_URL=' "${HOST_FORWARDS_FILE}" 2>/dev/null || true)"
  origin=""
  if [[ -n "${authority}" ]]; then
    origin="$(_cfg_unquote "$(sed -n 's/^T3CODE_PUBLIC_BASE_URL=//p' "${CONFIG_FILE}" 2>/dev/null | head -1 || true)")"
    want_port="${authority##*:}"
    origin_port=""
    if [[ -n "${origin}" ]]; then origin_port="$(url_authority "${origin}")"; origin_port="${origin_port##*:}"; fi
    # The HOST halves may legitimately be spelled differently (the service advertises the
    # VM's public name, the guest its CONSTRUCT_EXTERNAL_HOST); the PORT is what says
    # whether the origin is the forwarded one.
    if [[ -z "${origin}" || "${origin_port}" != "${want_port}" ]]; then origin=""; fi
  fi
  tmp="${HOST_FORWARDS_FILE}.tmp.$$"
  # `if`, not `[[ … ]] && printf`: the last test in the group decides the group's exit
  # status, so a run with nothing to advertise would "fail" and leave the STALE file --
  # which is precisely the case this rewrite exists to clear.
  {
    if [[ -n "${lines}" ]]; then printf '%s\n' "${lines}"; fi
    if [[ -n "${origin}" ]]; then printf 'T3_URL=%s\n' "${origin}"; fi
  } >"${tmp}" || { rm -f "${tmp}"; return 1; }
  chmod 0644 "${tmp}" || { rm -f "${tmp}"; return 1; }
  mv -f "${tmp}" "${HOST_FORWARDS_FILE}" || { rm -f "${tmp}"; return 1; }
  if [[ -n "${origin}" ]]; then
    ok "  T3: reachable at ${origin}"
  elif [[ -n "${authority}" ]]; then
    warn "  T3: the host forwards ${authority}, but the VM advertises no origin on it (its HTTPS setup did not come up)"
  fi
}

# The public PORT T3's advertised origin has to use: through a host forward a browser
# reaches the TLS listener on the port the SERVICE allocated, not on T3CODE_HTTPS_PORT,
# and T3CODE_PUBLIC_BASE_URL is what its pairing links (and the DPoP proofs bound to
# them) are built from. Empty everywhere else -- including every local install -- which
# is exactly today's behaviour.
#
# Read back from the status file rather than kept in a variable: run_step pipes the
# step into `tee`, so it runs in a SUBSHELL and nothing it assigns survives.
T3CODE_PUBLIC_PORT=""
T3CODE_PUBLIC_SCHEME=""
T3CODE_PUBLIC_HOST=""
_t3_forward_authority="$(host_forward_authority T3)"
if [[ -n "${_t3_forward_authority}" ]]; then
  _t3_forward_port="${_t3_forward_authority##*:}"
  if [[ "${_t3_forward_port}" =~ ^[0-9]+$ ]] && (( _t3_forward_port >= 1 && _t3_forward_port <= 65535 )); then
    T3CODE_PUBLIC_PORT="${_t3_forward_port}"
    # ...and, for an HTTPS forward, the host it is served under: on a shared port that is the
    # VM's own name only while T3 is its main forward (docs/https-forwards.md). A plain forward
    # is served under CONSTRUCT_EXTERNAL_HOST, the name T3's own certificate is issued for.
    if [[ "$(sed -n 's/^T3_HTTPS=//p' "${HOST_FORWARDS_FILE}" 2>/dev/null | head -1 || true)" == "true" ]]; then
      _t3_forward_host="${_t3_forward_authority%:*}"; _t3_forward_host="${_t3_forward_host#[}"; _t3_forward_host="${_t3_forward_host%]}"
      if [[ -n "${_t3_forward_host}" && "${_t3_forward_host}" =~ ^[A-Za-z0-9.:-]+$ ]]; then T3CODE_PUBLIC_HOST="${_t3_forward_host}"; fi
    fi
    # The host terminates TLS on this forward (docs/https-forwards.md): the advertised
    # origin is https even when T3's own HTTPS proxy is off.
    if [[ "$(sed -n 's/^T3_HTTPS=//p' "${HOST_FORWARDS_FILE}" 2>/dev/null | head -1 || true)" == "true" ]]; then
      T3CODE_PUBLIC_SCHEME="https"
    fi
  fi
fi
# Persist it for the standalone re-runs of setup-t3-https.sh / install-ai-tools.sh (the
# panel's T3 toggle, a manual re-run): they read T3CODE_PUBLIC_PORT back from config.env
# and would otherwise rebuild T3CODE_PUBLIC_BASE_URL on the VM-internal port, which no
# client of a service-managed VM can reach. Service-managed VMs only -- a local
# install's config.env never gains (or loses) the key, so it stays byte-identical.
if [[ -n "${CONSTRUCT_SERVICE_URL:-}" ]]; then
  if [[ -n "${T3CODE_PUBLIC_PORT}" ]]; then
    cfg T3CODE_PUBLIC_PORT "${T3CODE_PUBLIC_PORT}"
  elif [[ -f "${CONFIG_FILE}" ]] && grep -q '^T3CODE_PUBLIC_PORT=' "${CONFIG_FILE}"; then
    # No forward this run (denied / error / T3 off): a stale port must not be advertised.
    sed -i '/^T3CODE_PUBLIC_PORT=/d' "${CONFIG_FILE}"
  fi
  if [[ -n "${T3CODE_PUBLIC_SCHEME}" ]]; then
    cfg T3CODE_PUBLIC_SCHEME "${T3CODE_PUBLIC_SCHEME}"
  elif [[ -f "${CONFIG_FILE}" ]] && grep -q '^T3CODE_PUBLIC_SCHEME=' "${CONFIG_FILE}"; then
    sed -i '/^T3CODE_PUBLIC_SCHEME=/d' "${CONFIG_FILE}"
  fi
  if [[ -n "${T3CODE_PUBLIC_HOST}" ]]; then
    cfg T3CODE_PUBLIC_HOST "${T3CODE_PUBLIC_HOST}"
  elif [[ -f "${CONFIG_FILE}" ]] && grep -q '^T3CODE_PUBLIC_HOST=' "${CONFIG_FILE}"; then
    sed -i '/^T3CODE_PUBLIC_HOST=/d' "${CONFIG_FILE}"
  fi
fi

# 2b. Global git identity for the users that operate on the VM: CLAUDE_USER
#     (root -- used by VS Code Remote-SSH and the AI tools) and the SSH/seed user
#     (interactive logins). Values arrive from the host, defaulted there to the
#     host's own git identity; empty values are left unchanged. Deliberately NOT
#     written to config.env (it is `source`-d by other scripts, and a name with a
#     space would break that) -- `git config --global` is the store on the VM.
#     Optionally also enables git's plaintext credential store (the host warns
#     about the security trade-off before this is requested).
#     A failed write here is almost never about permissions -- see _git_write_diag.
configure_git_identity() {
  _git_seen=""
  _git_failed=0
  for _gu in "${CLAUDE_USER}" "${SSH_USER}"; do
    [[ -n "${_gu}" ]] || continue
    case " ${_git_seen} " in *" ${_gu} "*) continue ;; esac
    _git_seen="${_git_seen} ${_gu}"
    _gu_home="$(getent passwd "${_gu}" | cut -d: -f6)"
    if [[ -z "${_gu_home}" ]]; then warn "  skipping ${_gu}: no home directory"; _git_failed=1; continue; fi
    # Per-user, so the "why" below is printed for EVERY user whose writes failed
    # (_git_failed is sticky across users and can't answer that question).
    _gu_failed=0
    if [[ -n "${GIT_USER_NAME}" ]]; then
      sudo -H -u "${_gu}" git config --global user.name "${GIT_USER_NAME}" \
        || { warn "  could not set user.name for ${_gu}"; _git_failed=1; _gu_failed=1; }
    fi
    if [[ -n "${GIT_USER_EMAIL}" ]]; then
      sudo -H -u "${_gu}" git config --global user.email "${GIT_USER_EMAIL}" \
        || { warn "  could not set user.email for ${_gu}"; _git_failed=1; _gu_failed=1; }
    fi
    # Plaintext credential store: enable when requested; when explicitly declined,
    # remove only a store helper we may have set before (don't clobber another).
    _cred="(unchanged)"
    if [[ "${GIT_CREDENTIAL_STORE}" == "true" ]]; then
      if sudo -H -u "${_gu}" git config --global credential.helper store; then _cred="store (plaintext)"
      else warn "  could not enable credential.helper for ${_gu}"; _git_failed=1; _gu_failed=1; fi
    elif [[ "${GIT_CREDENTIAL_STORE}" == "false" ]]; then
      if [[ "$(sudo -H -u "${_gu}" git config --global credential.helper 2>/dev/null || true)" == "store" ]]; then
        sudo -H -u "${_gu}" git config --global --unset-all credential.helper || true
        _cred="disabled"
      fi
    fi
    if [[ "${_gu_failed}" -ne 0 ]]; then
      _git_write_diag "${_gu}" "${_gu_home}"
    fi
    ok "  ${_gu}: ${GIT_USER_NAME:-(unchanged)} <${GIT_USER_EMAIL:-(unchanged)}>  credentials: ${_cred}"
  done
  return "${_git_failed}"
}
if [[ -n "${GIT_USER_NAME}" || -n "${GIT_USER_EMAIL}" || -n "${GIT_CREDENTIAL_STORE}" ]]; then
  run_step optional "Configuring global git identity" configure_git_identity
fi

# 2c. SMB share of the workspace for the host PC. On by default; the host then
#     auto-mounts it (net use ... /savecred /persistent:yes). Credentials are
#     generated once and persisted into config.env, so re-provisions keep the
#     same login the host already saved. setup-smb-share.sh resolves the
#     SMB_SHARE/SMB_USER/... precedence (env/param > saved config > default), so
#     forward whatever the host passed (empty = use saved/default).
run_step optional "Setting up SMB share for the host" \
  env SMB_SHARE="${SMB_SHARE:-}" SMB_USER="${SMB_USER:-}" \
  SMB_SHARE_NAME="${SMB_SHARE_NAME:-}" SMB_PASSWORD="${SMB_PASSWORD:-}" \
  WORKSPACE_ROOT="${WORKSPACE_ROOT}" CONFIG_FILE="${CONFIG_FILE}" REPO_DIR="${REPO_DIR}" \
  bash "${REPO_DIR}/bin/setup-smb-share.sh"

# 3. Root SSH key so the host (VS Code Remote-SSH) can log in as root by key.
if [[ "${SETUP_ROOT_SSH_KEY}" == "true" ]]; then
  run_step critical "Setting up root SSH key" bash "${REPO_DIR}/bin/setup-root-ssh-key.sh"
fi

# 4. Install selected AI tools. TARGET_USER pins Claude Code's CLI + VS Code
#    extension settings to CLAUDE_USER (root) regardless of the sudo user.
IFS=',' read -ra _selected_ai_tools <<<"${AI_TOOLS}"
for _ai_tool in "${_selected_ai_tools[@]}"; do
  _ai_tool="${_ai_tool//[[:space:]]/}"
  # "none": every coding agent switched off for this VM.
  [[ -n "${_ai_tool}" && "${_ai_tool}" != none ]] || continue
  run_step optional "Installing AI tool: ${_ai_tool}" \
    env TARGET_USER="${CLAUDE_USER}" AI_TOOLS_OVERRIDE="${_ai_tool}" AI_CONSOLE_INTEGRATION=false \
    OPENCODE_BACKGROUND_WATCHER="${OPENCODE_BACKGROUND_WATCHER}" \
    bash "${REPO_DIR}/bin/install-ai-tools.sh"
done
# 4a. T3 Code web GUI: its own opt-in flag (panel settings toggle), not part of
#     the AI_TOOLS selection. When enabled, install/update + (re)start the
#     service; when disabled, stop a previously deployed service so the toggle
#     is honoured both ways (the install itself is left in place -- cheap, and
#     re-enabling is then instant).
if [[ "${T3CODE}" == "true" ]]; then
  # The public-port override is ADDED to the environment only when there is one, so a
  # local install's invocation is argument-for-argument what it has always been.
  _t3_public_port_env=()
  if [[ -n "${T3CODE_PUBLIC_PORT}" ]]; then
    _t3_public_port_env=("T3CODE_PUBLIC_PORT=${T3CODE_PUBLIC_PORT}")
    if [[ -n "${T3CODE_PUBLIC_SCHEME}" ]]; then _t3_public_port_env+=("T3CODE_PUBLIC_SCHEME=${T3CODE_PUBLIC_SCHEME}"); fi
    if [[ -n "${T3CODE_PUBLIC_HOST}" ]]; then _t3_public_port_env+=("T3CODE_PUBLIC_HOST=${T3CODE_PUBLIC_HOST}"); fi
  fi
  run_step optional "Installing T3 Code web GUI" \
    env TARGET_USER="${CLAUDE_USER}" AI_TOOLS_OVERRIDE=t3code AI_CONSOLE_INTEGRATION=false \
    T3CODE_BUILD_SOURCE="${T3CODE_BUILD_SOURCE}" T3CODE_CHANNEL="${T3CODE_CHANNEL}" T3CODE_PATCHED="${T3CODE_PATCHED}" \
    T3CODE_HTTPS="${T3CODE_HTTPS}" ${_t3_public_port_env[@]+"${_t3_public_port_env[@]}"} \
    bash "${REPO_DIR}/bin/install-ai-tools.sh"
else
  # A disabled T3 deployment must not cause the host handoff to offer a stale
  # patched Desktop installer from an earlier provision.
  rm -f /etc/construct/t3code-desktop-status
  rm -f /etc/construct/t3code-installed-build
  bash "${REPO_DIR}/bin/config-set.sh" "${CONFIG_FILE}" CONSTRUCT_T3_VOICE_INPUT false
  # Tear the TLS proxy down too: an https listener in front of a stopped T3 would
  # only produce 502s, and the advertised T3CODE_PUBLIC_BASE_URL must not survive
  # the feature being switched off. Keeps the CA, so re-enabling needs no new
  # Windows trust import.
  run_step optional "Disabling T3 Code HTTPS proxy (T3CODE=false)" \
    env CONFIG_FILE="${CONFIG_FILE}" REPO_DIR="${REPO_DIR}" \
    bash "${REPO_DIR}/bin/setup-t3-https.sh" --teardown
  if [[ -f /etc/systemd/system/t3code-serve.service ]]; then
    run_step optional "Disabling T3 Code web GUI (T3CODE=false)" \
      systemctl disable --now t3code-serve
  fi
fi

# Now that T3 has been set up (or switched off), record what a client can really open on
# the T3 host forward. Service-managed VMs only: a local install has no forwards file and
# this step does not run, so its output is unchanged.
if [[ -n "${CONSTRUCT_SERVICE_URL}" ]]; then
  run_step optional "Recording the forwarded T3 address" record_t3_forward_url
fi

run_step optional "Installing AI tool console integration" \
  env TARGET_USER="${CLAUDE_USER}" AI_TOOLS_OVERRIDE=none AI_CONSOLE_INTEGRATION=true \
  bash "${REPO_DIR}/bin/install-ai-tools.sh"

# 4b. Install the construct CLI so agents and users can manage project profiles,
#     raise host desktop notifications, expose ports, manage delegated child
#     VMs, use the key vault and change per-VM settings from the VM shell
#     (`construct project`, `construct notify`, `construct expose`, `construct vm`,
#     `construct secret`, `construct config`, `construct update`).
#     Runs every provision so an updated script always gets redeployed on
#     reprovision. Silent (install prints nothing), including the forward spool:
#     the default path's output must stay byte-identical.
install_construct_cli() {
  local bin_dir="${CONSTRUCT_BIN_DIR:-/usr/local/bin}"
  local forwards_dir="${CONSTRUCT_FORWARDS_DIR:-/etc/construct/forwards}"
  install -m 0755 "${REPO_DIR}/bin/construct" "${bin_dir}/construct" || return 1
  # `construct expose` execs this next to itself; the heartbeat unit runs the
  # reporter from the same directory.
  install -m 0755 "${REPO_DIR}/bin/construct-expose.sh" "${bin_dir}/construct-expose.sh" || return 1
  install -m 0755 "${REPO_DIR}/bin/construct-vm.sh" "${bin_dir}/construct-vm.sh" || return 1
  install -m 0755 "${REPO_DIR}/bin/construct-secret.sh" "${bin_dir}/construct-secret.sh" || return 1
  install -m 0755 "${REPO_DIR}/bin/construct-backup.sh" "${bin_dir}/construct-backup.sh" || return 1
  install -m 0755 "${REPO_DIR}/bin/construct-config.sh" "${bin_dir}/construct-config.sh" || return 1
  install -m 0755 "${REPO_DIR}/bin/construct-idle-report.sh" "${bin_dir}/construct-idle-report.sh" || return 1
  # `construct project` on a VM with a host service (docs/config-sync.md, "The new stack").
  install -m 0755 "${REPO_DIR}/bin/construct-project.sh" "${bin_dir}/construct-project.sh" || return 1
  # `construct update` (the VM's own update route at its engine).
  install -m 0755 "${REPO_DIR}/bin/construct-update.sh" "${bin_dir}/construct-update.sh" || return 1
  install -d -m 0755 "${bin_dir}/lib" || return 1
  install -m 0644 "${REPO_DIR}/bin/lib/construct-api.sh" "${bin_dir}/lib/construct-api.sh" || return 1
  # Forward spool (docs/expose.md): root-owned 0755, deliberately NOT 1777 like
  # the notification spool -- a request opens a port on the user's PC.
  install -d -m 0755 "${forwards_dir}" "${forwards_dir}/requests" \
    "${forwards_dir}/acks" "${forwards_dir}/close" || return 1
}
run_step optional "Installing construct CLI" install_construct_cli

# 4c. Reflink-seeded git worktrees (docs/worktrees.md). A post-checkout hook copies the
#     main worktree's ignored build outputs and dependencies into every new
#     `git worktree add` as reflinks, which cost no disk on the XFS root of new VMs
#     (the hook does nothing on ext4). It reaches repositories through git's init
#     template -- never core.hooksPath, which would override every repository's own
#     hooks -- and is added to the existing checkouts under WORKSPACE_ROOT that have
#     no post-checkout hook of their own.
setup_worktree_clone() {
  local bin_dir="${CONSTRUCT_BIN_DIR:-/usr/local/bin}"
  local template="${CONSTRUCT_GIT_TEMPLATE_DIR:-/usr/local/share/construct/git-template}"
  local hook="${REPO_DIR}/bin/git-template/hooks/post-checkout"
  local current gitdir target added=0
  install -m 0755 "${REPO_DIR}/bin/construct-worktree-clone.sh" "${bin_dir}/construct-worktree-clone.sh" || return 1
  # Start from git's stock template (description, info/exclude, sample hooks) so
  # setting init.templateDir changes nothing else about new repositories.
  rm -rf "${template}.new" && install -d -m 0755 "${template}.new" || return 1
  if [[ -d /usr/share/git-core/templates ]]; then
    cp -a /usr/share/git-core/templates/. "${template}.new/" || return 1
  fi
  install -D -m 0755 "${hook}" "${template}.new/hooks/post-checkout" || return 1
  rm -rf "${template}" && mv "${template}.new" "${template}" || return 1
  current="$(git config --system --get init.templateDir 2>/dev/null || true)"
  if [[ -z "${current}" ]]; then
    git config --system init.templateDir "${template}" || return 1
  elif [[ "${current}" != "${template}" ]]; then
    note "keeping the existing system init.templateDir (${current}); new clones get no worktree hook"
  fi
  for gitdir in "${WORKSPACE_ROOT}"/*/.git; do
    [[ -d "${gitdir}" ]] || continue
    [[ -z "$(git --git-dir="${gitdir}" config --get core.hooksPath 2>/dev/null)" ]] || continue
    target="${gitdir}/hooks/post-checkout"
    if [[ -e "${target}" ]] && ! grep -q "Installed by The Construct" "${target}" 2>/dev/null; then
      continue
    fi
    install -D -m 0755 "${hook}" "${target}" || return 1
    chown --reference="${gitdir}" "${target}" 2>/dev/null || true
    added=$((added + 1))
  done
  ok "worktree hook in the git template and ${added} existing checkout(s)"
}
run_step optional "Setting up reflink-seeded git worktrees" setup_worktree_clone

# The browser console is part of a service-managed primary, alongside its CLI.
# Configuration/identity have been written and Docker installed by this point.
#
# The gateway supports Hyper-V VMConnect and Proxmox VNC. Skip hosts without the
# `console` feature. An older service without /health, or one that cannot be asked,
# keeps the existing behaviour and installs the gateway.
service_offers_feature() {
  local feature="$1" token_file="${CONSTRUCT_VM_TOKEN_FILE:-/etc/construct/vm-token}" ca="/etc/construct/service-ca.pem"
  local -a args=(--silent --show-error --max-time 15 -H "Accept: application/json")
  [[ -r "${token_file}" ]] || return 0
  [[ -f "${ca}" ]] && args+=(--cacert "${ca}")
  local body
  body="$(curl "${args[@]}" -H "Authorization: VmToken $(cat "${token_file}")" "${CONSTRUCT_SERVICE_URL%/}/api/v1/health" 2>/dev/null)" || return 0
  printf '%s' "${body}" | grep -q '"apiFeatures"' || return 0
  printf '%s' "${body}" | grep -q "\"${feature}\"" && return 0
  return 1
}
# OPTIONAL on a service-managed primary too: the gateway's image comes from Docker Hub, which
# a company network can block outright. A VM without its browser console is usable and the
# host can still be reached; a VM whose provisioning stopped here was neither. The failure
# reaches the loud summary, and console-viewer/install.sh can be re-run once the registry is
# reachable (or a mirror is configured).
if [[ -n "${CONSTRUCT_SERVICE_URL}" ]] && ! service_offers_feature console; then
  note "==> Skipping the browser console gateway (the host service offers no console)"
elif [[ -n "${CONSTRUCT_SERVICE_URL}" ]]; then
  run_step optional "Installing browser console gateway" \
    bash "${REPO_DIR}/console-viewer/install.sh"
elif command -v docker >/dev/null 2>&1; then
  run_step optional "Installing browser console gateway" bash "${REPO_DIR}/console-viewer/install.sh"
fi

# 4c. Notification spool for `construct notify`. On tmpfs (/run) deliberately: a
#     reboot must not replay stale notifications at the host. The tmpfiles.d entry
#     recreates it on every boot; --create makes it exist right now too.
setup_notify_spool() {
  install -m 0644 "${REPO_DIR}/systemd/construct-notify.conf" /etc/tmpfiles.d/construct-notify.conf || return 1
  systemd-tmpfiles --create /etc/tmpfiles.d/construct-notify.conf 2>/dev/null || install -d -m 1777 /run/construct/notify
  ok "  notification spool: /run/construct/notify"
}
run_step optional "Setting up the notification spool" setup_notify_spool

# 4c. OOM ranking: under memory pressure the kernel takes builds and browsers
#     before the T3 server and the agent CLIs (see bin/construct-oom-guard.sh).
setup_oom_guard() {
  local unit_dir="${CONSTRUCT_SYSTEMD_DIR:-/etc/systemd/system}"
  local bin_dir="${CONSTRUCT_BIN_DIR:-/usr/local/bin}"
  local systemctl_bin="${CONSTRUCT_SYSTEMCTL:-systemctl}"
  install -m 0755 "${REPO_DIR}/bin/construct-oom-guard.sh" "${bin_dir}/construct-oom-guard.sh" || return 1
  install -m 0644 "${REPO_DIR}/systemd/construct-oom-guard.service" "${unit_dir}/construct-oom-guard.service" || return 1
  "${systemctl_bin}" daemon-reload || return 1
  "${systemctl_bin}" enable construct-oom-guard.service || return 1
  # restart, not start: a reprovision must pick up a changed script.
  "${systemctl_bin}" restart construct-oom-guard.service || return 1
  ok "  OOM guard: coding agents are ranked last for the OOM killer"
}
run_step optional "Setting up the OOM guard" setup_oom_guard

# 4c. pkill, pgrep and pidwait that skip their caller's own process chain (see
#     bin/construct-procps-guard.sh). Agents run each command as `bash -c '<command>'`,
#     so a stock `pkill -f <pattern>` also kills the agent's own shell. A file in the
#     way that is not ours stays; without --ignore-ancestors (procps-ng < 4.0.3) the
#     stock tools are left in place.
setup_procps_guard() {
  local bin_dir="${CONSTRUCT_BIN_DIR:-/usr/local/bin}"
  local procps_dir="${CONSTRUCT_PROCPS_DIR:-/usr/bin}"
  local name target supported=false
  "${procps_dir}/pgrep" --help 2>/dev/null | grep -q -- '--ignore-ancestors' && supported=true
  for name in pkill pgrep pidwait; do
    target="${bin_dir}/${name}"
    if [[ -e "${target}" || -L "${target}" ]] && ! grep -qs "Installed by The Construct" "${target}"; then
      note "  keeping ${target}: it was not installed by The Construct"
      continue
    fi
    if [[ "${supported}" == true && -x "${procps_dir}/${name}" ]]; then
      install -m 0755 "${REPO_DIR}/bin/construct-procps-guard.sh" "${target}" || return 1
    else
      rm -f "${target}" || return 1
    fi
  done
  if [[ "${supported}" == true ]]; then
    ok "  pkill/pgrep/pidwait: the calling shell and its parents are never matched"
  else
    note "  procps has no --ignore-ancestors; pkill/pgrep stay stock"
  fi
}
run_step optional "Keeping pkill/pgrep off the calling shell" setup_procps_guard

# 4d. Guest activity heartbeat (plan §4.7). ONLY for a service-managed VM: the
#     host service is what enforces idle policy, and a local install must gain no
#     new units at all. Both branches are silent on the default path -- the enable
#     branch cannot run without CONSTRUCT_SERVICE_URL, and the disable branch says
#     nothing (it has nothing to do unless a service-managed VM was moved back).
setup_idle_report_timer() {
  local interval="${1:-60}"
  # Belt and braces with the resolution above: a zero/absurd interval must never
  # reach the unit file, where systemd would read it as "timer disabled".
  if ! [[ "${interval}" =~ ^[0-9]+$ ]] || (( interval < 5 || interval > 3600 )); then
    interval=60
  fi
  local unit_dir="${CONSTRUCT_SYSTEMD_DIR:-/etc/systemd/system}"
  local systemctl_bin="${CONSTRUCT_SYSTEMCTL:-systemctl}"
  install -d -m 0755 "${unit_dir}" || return 1
  install -m 0644 "${REPO_DIR}/systemd/construct-idle-report.service" "${unit_dir}/construct-idle-report.service" || return 1
  install -m 0644 "${REPO_DIR}/systemd/construct-idle-report.timer" "${unit_dir}/construct-idle-report.timer" || return 1
  if [[ "${interval}" != "60" ]]; then
    sed -i -e "s/^OnBootSec=.*/OnBootSec=${interval}/" \
           -e "s/^OnUnitActiveSec=.*/OnUnitActiveSec=${interval}/" \
           "${unit_dir}/construct-idle-report.timer" || return 1
  fi
  "${systemctl_bin}" daemon-reload || return 1
  "${systemctl_bin}" enable --now construct-idle-report.timer || return 1
  ok "  activity heartbeat: every ${interval}s to ${CONSTRUCT_SERVICE_URL}"
}
remove_idle_report_timer() {
  local unit_dir="${CONSTRUCT_SYSTEMD_DIR:-/etc/systemd/system}"
  local systemctl_bin="${CONSTRUCT_SYSTEMCTL:-systemctl}"
  [[ -f "${unit_dir}/construct-idle-report.timer" ]] || return 0
  "${systemctl_bin}" disable --now construct-idle-report.timer >/dev/null 2>&1 || true
  rm -f "${unit_dir}/construct-idle-report.timer" "${unit_dir}/construct-idle-report.service"
  "${systemctl_bin}" daemon-reload >/dev/null 2>&1 || true
}
if [[ -n "${CONSTRUCT_SERVICE_URL}" ]]; then
  run_step optional "Setting up the activity heartbeat timer" \
    setup_idle_report_timer "${CONSTRUCT_IDLE_REPORT_INTERVAL_SEC}"
else
  remove_idle_report_timer || true
fi

setup_usage_report_timer() {
  local unit_dir="${CONSTRUCT_SYSTEMD_DIR:-/etc/systemd/system}"
  local bin_dir="${CONSTRUCT_BIN_DIR:-/usr/local/bin}"
  local systemctl_bin="${CONSTRUCT_SYSTEMCTL:-systemctl}"
  local state_dir="${CONSTRUCT_USAGE_STATE_DIR:-/var/lib/construct/usage}"
  install -d -m 0755 "${unit_dir}" "${bin_dir}/lib" || return 1
  install -m 0755 "${REPO_DIR}/bin/construct-usage-report.sh" "${bin_dir}/construct-usage-report.sh" || return 1
  install -m 0644 "${REPO_DIR}/extension/vm/usage-collect.sh" "${bin_dir}/lib/usage-collect.sh" || return 1
  install -m 0644 "${REPO_DIR}/bin/lib/usage-normalize.jq" "${bin_dir}/lib/usage-normalize.jq" || return 1
  # The report says whether each agent is signed in, by the sign-in script's checks.
  install -m 0644 "${REPO_DIR}/bin/construct-agent-sign-in.py" "${bin_dir}/lib/construct-agent-sign-in.py" || return 1
  install -m 0644 "${REPO_DIR}/systemd/construct-usage-report.service" "${unit_dir}/construct-usage-report.service" || return 1
  install -m 0644 "${REPO_DIR}/systemd/construct-usage-report.timer" "${unit_dir}/construct-usage-report.timer" || return 1
  sed -i "s/^OnUnitActiveSec=.*/OnUnitActiveSec=${CONSTRUCT_USAGE_REPORT_INTERVAL_MIN}min/" "${unit_dir}/construct-usage-report.timer" || return 1
  [[ ! -f "${state_dir}/backfilled" ]] || rm -- "${state_dir}/backfilled" || return 1
  "${systemctl_bin}" daemon-reload || return 1
  "${systemctl_bin}" enable --now construct-usage-report.timer
}
if [[ -n "${CONSTRUCT_SERVICE_URL}" ]]; then
  run_step optional "Setting up the token usage timer" setup_usage_report_timer
elif [[ -f "${CONSTRUCT_SYSTEMD_DIR:-/etc/systemd/system}/construct-usage-report.timer" ]]; then
  "${CONSTRUCT_SYSTEMCTL:-systemctl}" disable --now construct-usage-report.timer >/dev/null 2>&1 || true
fi

# The endpoint can change after provisioning when a Proxmox VM changes mode or address.
setup_endpoint_refresh() {
  local unit_dir="${CONSTRUCT_SYSTEMD_DIR:-/etc/systemd/system}"
  local bin_dir="${CONSTRUCT_BIN_DIR:-/usr/local/bin}"
  local systemctl_bin="${CONSTRUCT_SYSTEMCTL:-systemctl}"
  install -m 0755 "${REPO_DIR}/bin/construct-endpoint-refresh.sh" "${bin_dir}/construct-endpoint-refresh.sh" || return 1
  install -m 0644 "${REPO_DIR}/systemd/construct-endpoint-refresh.service" "${unit_dir}/construct-endpoint-refresh.service" || return 1
  "${systemctl_bin}" daemon-reload || return 1
  "${systemctl_bin}" enable construct-endpoint-refresh.service
}
if [[ -n "${CONSTRUCT_SERVICE_URL}" ]]; then
  run_step optional "Setting up endpoint refresh at boot" setup_endpoint_refresh
fi

# 5. Merge selected project profiles into the runtime config.
run_step optional "Generating runtime config" bash "${REPO_DIR}/bin/generate-runtime-config.sh"

# 5a. Configure the agent-native MCP servers the selected projects declare into
#     Claude / Codex / Opencode (reads generated.json -> .mcpServers). Runs after
#     the AI tools are installed (step 4) and the runtime config exists (step 5).
run_step optional "Configuring MCP servers for the AI tools" \
  env AI_TOOLS="${AI_TOOLS}" CLAUDE_USER="${CLAUDE_USER}" AGENT_HOME="${AGENT_HOME:-/opt/construct}" \
  WORKSPACE_ROOT="${WORKSPACE_ROOT}" \
  bash "${REPO_DIR}/bin/configure-mcp.sh"

# 5b. Install the runtimes (node/python/dotnet) the selected projects declare.
if [[ "${INSTALL_SDKS}" == "true" ]]; then
  run_step optional "Installing project SDKs/runtimes" bash "${REPO_DIR}/bin/install-sdks.sh"
fi

# 5c. Seed git credentials for cloning private repos, if the host supplied any.
#     Written to a temp file consulted ONLY for the checkout below (via a
#     per-invocation `store --file=` helper), so they are not persisted by
#     default. When GIT_CREDENTIAL_STORE=true they are ALSO merged into the
#     operating users' ~/.git-credentials so they survive for later pushes/pulls
#     (and are captured by a future config export).
_clone_creds_file=""
if [[ -n "${GIT_CLONE_CREDENTIALS}" ]]; then
  _clone_creds_file="${_PROVISION_LOG_DIR}/clone-credentials"
  seed_git_credentials() {
    local creds_file="$1"
    : >"${creds_file}" || return
    chmod 600 "${creds_file}" || return
    printf '%s\n' "${GIT_CLONE_CREDENTIALS}" >"${creds_file}" || return
    if [[ "${GIT_CREDENTIAL_STORE}" != "true" ]]; then
      note "git credentials will be used for checkout only (not persisted)"
      return 0
    fi
    _cred_seen=""
    for _gu in "${CLAUDE_USER}" "${SSH_USER}"; do
      [[ -n "${_gu}" ]] || continue
      case " ${_cred_seen} " in *" ${_gu} "*) continue ;; esac
      _cred_seen="${_cred_seen} ${_gu}"
      _gu_home="$(getent passwd "${_gu}" | cut -d: -f6)"
      [[ -n "${_gu_home}" ]] || continue
      _cf="${_gu_home}/.git-credentials"
      touch "${_cf}" || return
      chmod 600 "${_cf}" || return
      chown "${_gu}:${_gu}" "${_cf}" 2>/dev/null || true
      while IFS= read -r _line; do
        [[ -n "${_line}" ]] || continue
        grep -qxF "${_line}" "${_cf}" 2>/dev/null || printf '%s\n' "${_line}" >>"${_cf}" || return
      done <"${creds_file}"
    done
    ok "git credentials stored for:${_cred_seen}"
  }
  run_step optional "Seeding git credentials for repo checkout" seed_git_credentials "${_clone_creds_file}"
fi

# 6. Optionally check out project repos (needs Git auth on the VM). When clone
#    credentials were seeded, point a one-shot credential.helper at the temp file
#    via GIT_CONFIG_* so the clone authenticates without an interactive prompt.
#    The VM's own store comes after it, as in the deferred phase: a repo whose
#    token only the VM keeps (~/.git-credentials) still fetches. It is asked only
#    (get): git hands a credential that worked to every helper to store, and the
#    seeded one must not replace the VM's own (GIT_CREDENTIAL_STORE decides that).
if [[ "${CHECKOUT_PROJECTS}" == "true" && "${DEFER_PROJECT_COMMANDS:-false}" == "true" ]]; then
  note "Project checkout deferred until the saved config is restored (its git credentials and config apply then)"
elif [[ "${CHECKOUT_PROJECTS}" == "true" ]]; then
  if [[ -n "${_clone_creds_file}" && -s "${_clone_creds_file}" ]]; then
    run_step optional "Checking out project repos" \
      env GIT_CONFIG_COUNT=3 \
      GIT_CONFIG_KEY_0=credential.helper \
      GIT_CONFIG_VALUE_0= \
      GIT_CONFIG_KEY_1=credential.helper \
      GIT_CONFIG_VALUE_1="store --file=${_clone_creds_file}" \
      GIT_CONFIG_KEY_2=credential.helper \
      GIT_CONFIG_VALUE_2='!f() { if [ "$1" = get ]; then git credential-store get; fi; }; f' \
      bash "${REPO_DIR}/bin/checkout-projects.sh"
  else
    run_step optional "Checking out project repos" bash "${REPO_DIR}/bin/checkout-projects.sh"
  fi
else
  # Say so out loud: a silent skip here has repeatedly read as "cloning is
  # broken" when the real cause was an upstream selection/profile decision.
  step "Skipping project checkout (CHECKOUT_PROJECTS=${CHECKOUT_PROJECTS})"
  note "    The host decided the selected projects (PROJECTS=${PROJECTS}) declare no repos."
  note "    If that's wrong: check the profile's repos[] on the host and that it's selected,"
  note "    then re-run -- or clone manually on the VM: bash ${REPO_DIR}/bin/checkout-projects.sh"
fi

# Drop the transient clone-credentials temp file (created above, used only for
# the checkout). Persisted copies, if any, live in ~/.git-credentials.
if [[ -n "${_clone_creds_file}" ]]; then rm -f "${_clone_creds_file}" || true; fi

# 6b. Run the custom provisioning commands the selected projects declare. Placed
#     after the checkout so each command runs from inside its project's cloned
#     repo, and after the SDKs (step 5b) so build/install steps find their
#     runtimes. Runs every provision; a failing command warns but never aborts.
#     The runner parallelizes profiles internally and waits for all of them:
#     keep this synchronous call between checkout and the following stages.
if [[ "${DEFER_PROJECT_COMMANDS:-false}" == "true" ]]; then
  note "Project provisioning commands deferred until the saved config is restored"
else
  run_step optional "Running project provisioning commands" \
    env WORKSPACE_ROOT="${WORKSPACE_ROOT}" AGENT_HOME="${AGENT_HOME:-/opt/construct}" \
    bash "${REPO_DIR}/bin/run-provision-commands.sh"
fi

# 6c. The port forwards the selected projects declare (`forwards`, docs/projects.md).
#     Forwards are VM state that a reinstall deletes with the VM; this step is what
#     brings back the ones a profile asks for, get-or-create, so a reprovision adds
#     nothing twice. After 6b so a project's own server can already be up; needs the
#     VM token (2a) and generated.json (5). Not deferred with the project commands:
#     the restore changes nothing it depends on.
run_step optional "Requesting project port forwards" \
  env CONFIG_FILE="${CONFIG_FILE}" AGENT_HOME="${AGENT_HOME:-/opt/construct}" \
  bash "${REPO_DIR}/bin/project-forwards.sh"

# 7. (Re)start the agent service. Use restart, NOT start: construct.service is
#    Type=oneshot + RemainAfterExit=yes, so on a reprovision it is already "active"
#    and a plain `start` is a no-op that would NOT re-run ExecStartPre
#    (generate-runtime-config.sh) or `docker compose up -d`. A reprovision no longer
#    reboots the VM (only a full install/reinstall does), so restart here re-applies
#    the freshly regenerated runtime/compose config live -- the job the post-provision
#    reboot used to do. On a fresh install the unit is inactive and restart just starts it.
if [[ "${START_SERVICE}" == "true" ]]; then
  run_step optional "(Re)starting construct service" systemctl restart construct
fi

# 8. Install the VS Code CLI ("VS Code Server", for Remote-SSH) and -- when the
#    tunnel is selected or already registered/deployed -- (re)deploy the
#    code-tunnel service. Kept LAST so any device sign-in link is the final thing
#    the (streamed) provisioning output shows; the host script then pauses for the
#    sign-in before finishing (and, on a full install/reinstall, rebooting).
if [[ "${VSCODE_SERVER}" == "true" ]]; then
  run_step optional "Setting up VS Code server / serve-web / tunnel" \
    env VSCODE_SERVER="${VSCODE_SERVER}" VSCODE_SERVE_WEB="${VSCODE_SERVE_WEB}" VSCODE_TUNNEL="${VSCODE_TUNNEL}" \
    VSCODE_SERVE_WEB_TOKEN_B64="${VSCODE_SERVE_WEB_TOKEN_B64:-}" \
    VSCODE_CLIENT_COMMIT="${VSCODE_CLIENT_COMMIT:-}" \
    CLAUDE_PARTIAL_STREAMING="${CLAUDE_PARTIAL_STREAMING}" \
    MIC_PASSTHROUGH="${MIC_PASSTHROUGH}" \
    bash "${REPO_DIR}/bin/install-vscode.sh"
fi

# 9. Record provisioning timestamps so the control panel can surface when this VM
#    was first installed and last (re)provisioned. INSTALLED_AT is written once and
#    preserved across reprovisions (a fresh install has no marker yet); it also
#    heals a VM provisioned before this marker existed by seeding it now.
#    REPROVISIONED_AT is rewritten on EVERY successful run, so a reprovision moves
#    it. Written last so it only records a provision that reached the end. The file
#    is a config.env-style KEY=VALUE so config-set.sh's idempotent merge and the
#    control panel's sed reader both handle it. Best-effort: never abort the run.
MARKER_FILE="${MARKER_FILE:-/etc/construct/provisioned.env}"
mark() { bash "${REPO_DIR}/bin/config-set.sh" "${MARKER_FILE}" "$1" "$2"; }
record_timestamps() {
  local now
  now="$(date -u +%Y-%m-%dT%H:%M:%SZ)" || return
  if [[ -f "${MARKER_FILE}" ]] && grep -Eq '^INSTALLED_AT=.+' "${MARKER_FILE}"; then
    note "    INSTALLED_AT preserved (first install unchanged)"
  else
    mark INSTALLED_AT "${now}" || return
    note "    INSTALLED_AT=${now}"
  fi
  mark REPROVISIONED_AT "${now}" || return
  note "    REPROVISIONED_AT=${now}"
  # The Construct commit THIS run provisioned with -- the guest's own copy of the host's
  # per-instance provisionedCommit marker, and the SOURCE OF TRUTH for "is this VM behind
  # the installed Construct": the control panel probes it, so a VM some other PC
  # provisioned is still judged correctly. CONSTRUCT_VERSION is already in the environment
  # (Provision-AgentVM.ps1 passes the installed commit, or the literal 'unversioned' when
  # it could not resolve one). An UNKNOWN value leaves the key ABSENT rather than
  # recording a lie -- a run without a version writes a byte-identical marker file and
  # prints nothing extra.
  local commit="${CONSTRUCT_VERSION:-}"
  if [[ "${commit}" =~ ^[0-9a-f]{7,64}$ ]]; then
    mark CONSTRUCT_COMMIT "${commit}" || return
    note "    CONSTRUCT_COMMIT=${commit}"
  elif [[ -f "${MARKER_FILE}" ]] && grep -Eq '^CONSTRUCT_COMMIT=' "${MARKER_FILE}"; then
    # THIS run could not say which commit it provisioned with, so whatever is recorded is
    # now a statement about a DIFFERENT provisioning than the one that just happened -- a
    # lie the panel would compare against installedCommit. REMOVE the key rather than
    # empty it: "absent" is the one shape both readers already treat as unknown, and the
    # contract is that an unset/unusable CONSTRUCT_VERSION leaves no key behind at all.
    # Rewritten in place (> keeps the inode, the owner and the mode; the chmod below is
    # belt and braces), and only when a key is actually there -- a marker file that never
    # had one keeps exactly the bytes it has today.
    local kept
    kept="$(grep -v '^CONSTRUCT_COMMIT=' "${MARKER_FILE}" || true)"
    printf '%s\n' "${kept}" >"${MARKER_FILE}" || return
    note "    CONSTRUCT_COMMIT removed (this Construct could not resolve its own commit)"
  fi
  # What the host engine provisioned with (design 7.5): the source payload's sha256, the hash of
  # the settings and profiles it applied, and its release channel. Written only when the engine
  # gives them; a run without them (the PowerShell path) leaves the file as it was.
  if [[ "${CONSTRUCT_PAYLOAD_HASH:-}" =~ ^[0-9a-f]{64}$ ]]; then
    mark CONSTRUCT_PAYLOAD_HASH "${CONSTRUCT_PAYLOAD_HASH}" || return
  fi
  if [[ "${CONSTRUCT_DESIRED_HASH:-}" =~ ^[0-9a-f]{64}$ ]]; then
    mark CONSTRUCT_DESIRED_HASH "${CONSTRUCT_DESIRED_HASH}" || return
  fi
  if [[ "${CONSTRUCT_CHANNEL:-}" =~ ^[A-Za-z0-9._/-]{1,64}$ ]]; then
    mark CONSTRUCT_CHANNEL "${CONSTRUCT_CHANNEL}" || return
  fi
  chmod 0644 "${MARKER_FILE}"
}
run_step optional "Recording provisioning timestamps" record_timestamps

_finish_provision 0
