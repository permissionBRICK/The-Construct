#!/usr/bin/env bash
# construct-idle-report.sh — the guest half of idle detection (plan §4.7).
#
# Run once per CONSTRUCT_IDLE_REPORT_INTERVAL_SEC by construct-idle-report.timer,
# it answers ONE question for the host service: is anything happening on this VM?
#
#   POST {CONSTRUCT_SERVICE_URL}/api/v1/vms/{instance}/activity
#   {"busy":true,"reasons":["ssh-session","agent-log:claude"]}
#
# The service saves a VM whose forwards are idle AND whose guest says it is idle,
# so a `busy` heartbeat is what keeps an unattended agent job alive with nobody
# connected. The probes read what says WORK is happening -- a connection, an
# agent transcript being written, a T3 Code thread at work, provisioning -- and
# nothing that merely says a process exists: resident agent servers burn CPU
# around the clock and would otherwise pin every VM as busy forever
# (decided 2026-09-17). An agent waiting on a question writes nothing and
# is idle by design.
#
# Local installs have no service: with CONSTRUCT_SERVICE_URL empty this exits 0
# without doing anything, and provision.sh does not even install the timer.
#
# Nothing here is fatal — a failed POST is logged to the journal and retried by
# the next tick. The VM token is read from a 0600 file and handed to curl through
# a header file (-H @file), never on the command line.
#
# Every probe reads its command/path from an overridable variable so the tests can
# stub them; see docs/expose.md ("Activity heartbeat").
set -uo pipefail

CONFIG_FILE="${CONFIG_FILE:-/etc/construct/config.env}"
VM_TOKEN_FILE="${CONSTRUCT_VM_TOKEN_FILE:-/etc/construct/vm-token}"
PROVISION_MARKER="${CONSTRUCT_PROVISION_MARKER:-/run/construct/provisioning}"
PROC_DIR="${CONSTRUCT_IDLE_PROC_DIR:-/proc}"
SS_CMD="${CONSTRUCT_IDLE_SS:-ss}"
WHO_CMD="${CONSTRUCT_IDLE_WHO:-who}"
CURL="${CONSTRUCT_IDLE_CURL:-${CONSTRUCT_CURL:-curl}}"
SSH_PORT="${CONSTRUCT_IDLE_SSH_PORT:-22}"
DRY_RUN="${CONSTRUCT_IDLE_DRY_RUN:-false}"
API_TIMEOUT="${CONSTRUCT_SERVICE_TIMEOUT_SEC:-20}"
# What a "vaultScrub": true reply starts (as `<cmd> secret _scrub`), and how.
SCRUB_CMD="${CONSTRUCT_IDLE_SCRUB_CMD:-}"
SYSTEMD_RUN="${CONSTRUCT_IDLE_SYSTEMD_RUN:-systemd-run}"
# What a "backupDue": true reply starts (as `<cmd> backup create --trigger <t>`),
# and the systemctl that tells whether the previous backup still runs.
BACKUP_CMD="${CONSTRUCT_IDLE_BACKUP_CMD:-}"
SYSTEMCTL="${CONSTRUCT_IDLE_SYSTEMCTL:-systemctl}"
# The project profiles (docs/config-sync.md, "The new stack"): their digest goes
# with the report, and open conflicts in the reply start `<cmd> project conflicts --start`.
PROJECTS_STORE="${PROJECTS_STORE:-/opt/construct/projects}"
CONFLICTS_CMD="${CONSTRUCT_IDLE_CONFLICTS_CMD:-}"

log() { printf 'construct-idle-report: %s\n' "$*" >&2; }

# ── configuration ────────────────────────────────────────────────────────────
# Narrow key lookup, NOT `source`: config.env must not be able to set internal
# variables of this script (same discipline as construct-expose.sh).

_cfg_unquote() {
  local v="$1"
  if [[ ${#v} -ge 2 && "${v}" == \'*\' ]]; then
    v="${v:1:${#v}-2}"
    v="${v//\'\\\'\'/\'}"
  fi
  printf '%s' "${v}"
}

cfg_saved() {
  local key="$1" raw=""
  [[ -f "${CONFIG_FILE}" ]] || return 0
  raw="$(sed -n "s/^${key}=//p" "${CONFIG_FILE}" | head -1 || true)"
  _cfg_unquote "${raw}"
}

cfg_resolve() {
  local explicit="$1" key="$2" fallback="$3" saved
  if [[ -n "${explicit}" ]]; then printf '%s' "${explicit}"; return 0; fi
  saved="$(cfg_saved "${key}")"
  printf '%s' "${saved:-${fallback}}"
}

SERVICE_URL="$(cfg_resolve "${CONSTRUCT_SERVICE_URL:-}" CONSTRUCT_SERVICE_URL "")"
SERVICE_URL="${SERVICE_URL%/}"
INSTANCE_NAME="$(cfg_resolve "${CONSTRUCT_INSTANCE_NAME:-}" CONSTRUCT_INSTANCE_NAME \
  "$(hostname 2>/dev/null | tr '[:upper:]' '[:lower:]' || echo vm)")"
INTERVAL="$(cfg_resolve "${CONSTRUCT_IDLE_REPORT_INTERVAL_SEC:-}" CONSTRUCT_IDLE_REPORT_INTERVAL_SEC 60)"
CA_FILE="$(cfg_resolve "${CONSTRUCT_SERVICE_CA_FILE:-}" CONSTRUCT_SERVICE_CA_FILE "")"
AUTH_SCHEME="$(cfg_resolve "${CONSTRUCT_SERVICE_AUTH_SCHEME:-}" CONSTRUCT_SERVICE_AUTH_SCHEME VmToken)"
# The interval has to be a POSITIVE, sane number of seconds: 0 is not "as often
# as possible", it is a timer systemd treats as disabled, and here it would also
# shrink the tmux freshness window to nothing. Anything unusable falls back to
# the default rather than quietly weakening the heartbeat.
# (INTERVAL_MIN/MAX are the same bounds provision.sh applies to the timer unit.)
INTERVAL_MIN=5
INTERVAL_MAX=3600
if ! [[ "${INTERVAL}" =~ ^[0-9]+$ ]] || (( INTERVAL < INTERVAL_MIN || INTERVAL > INTERVAL_MAX )); then
  INTERVAL=60
fi

# Local mode: nothing to report to. Silent and successful — this is the default
# path on every existing install.
if [[ -z "${SERVICE_URL}" ]] && [[ "${DRY_RUN}" != "true" ]]; then
  exit 0
fi

# ── probes ───────────────────────────────────────────────────────────────────

REASONS=()
WATCHES=()

add_reason() {
  local reason="$1" existing
  for existing in ${REASONS[@]+"${REASONS[@]}"}; do
    [[ "${existing}" == "${reason}" ]] && return 0
  done
  REASONS+=("${reason}")
}

# (a) Somebody is connected: an established TCP session on sshd's port covers
# a shell, VS Code Remote-SSH, scp and every tunnel riding that connection.
#
# Each source returns 1 when it could not answer at all, which is NOT the same as
# "answered: nobody is connected" -- a probe that cannot run must degrade to the
# next source, never to a false idle.
_ss_session_count() {
  local out
  command -v "${SS_CMD}" >/dev/null 2>&1 || return 1
  # An ss that exists but fails (unsupported filter syntax, a netlink hiccup,
  # restricted permissions) must not be read as an empty connection table.
  out="$("${SS_CMD}" -tn state established "( sport = :${SSH_PORT} )" 2>/dev/null)" || return 1
  # Count every row but ss's header and the connections of Construct's own watches, matched by
  # both ends; a row's last two fields are its local and its peer address:port.
  local watches line peer local_end key count=0
  local -a fields
  watches="$(_watch_connections)"
  while IFS= read -r line; do
    read -r -a fields <<<"${line}"
    [[ ${#fields[@]} -ge 2 && "${fields[0]}" != Recv-Q ]] || continue
    peer="${fields[${#fields[@]}-1]}"
    local_end="${fields[${#fields[@]}-2]}"
    if [[ -n "${watches}" ]]; then
      key="$(_address_key "${peer%:*}"):${peer##*:} $(_address_key "${local_end%:*}"):${local_end##*:}"
      if grep -qxF -- "${key}" <<<"${watches}"; then
        WATCHES+=("ssh-watch:${key}")
        continue
      fi
    fi
    count=$((count + 1))
  done <<<"${out}"
  SSH_COUNT="${count}"
}

# Construct's own long-lived SSH sessions (the device agent's notification watch,
# extension/vm/notify-watch.sh) record their connection in WATCH_DIR, one file per watch named
# after its pid, holding its $SSH_CONNECTION. Such a connection is not somebody using the VM. A
# record whose process is gone is stale and does not hide anything.
WATCH_DIR="${CONSTRUCT_IDLE_WATCH_DIR:-/run/construct/watch-sessions}"
# One spelling for an address: no brackets, no IPv4-mapped prefix.
_address_key() { local a="${1#[}"; a="${a%]}"; printf '%s' "${a#::ffff:}"; }
# One line per live watch: "<peer address>:<port> <local address>:<port>", both ends of its connection.
_watch_connections() {
  local f pid ip port server_ip server_port _rest
  for f in "${WATCH_DIR}"/*; do
    [[ -f "${f}" ]] || continue
    pid="${f##*-}"
    [[ "${pid}" =~ ^[0-9]+$ && -d "${PROC_DIR}/${pid}" ]] || continue
    read -r ip port server_ip server_port _rest <"${f}" 2>/dev/null || continue
    [[ -n "${ip}" && "${port}" =~ ^[0-9]+$ && -n "${server_ip}" && "${server_port}" =~ ^[0-9]+$ ]] || continue
    printf '%s:%s %s:%s\n' "$(_address_key "${ip}")" "${port}" "$(_address_key "${server_ip}")" "${server_port}"
  done
  return 0
}

_who_session_count() {
  local out
  command -v "${WHO_CMD}" >/dev/null 2>&1 || return 1
  out="$("${WHO_CMD}" 2>/dev/null)" || return 1
  printf '%s\n' "${out}" | grep -c '[^[:space:]]' || true
}

probe_ssh_sessions() {
  local SSH_COUNT="" count=""
  _ss_session_count && count="${SSH_COUNT}"
  if [[ -z "${count}" ]]; then
    count="$(_who_session_count)" || count=""
  fi
  if [[ "${count}" =~ ^[0-9]+$ ]] && (( count > 0 )); then
    add_reason "ssh-session"
  fi
}

# (b) An agent is actually working: its own transcript is being written. Claude
# Code appends to ~/.claude/projects/<project>/<session>.jsonl, Codex to
# ~/.codex/sessions/<y>/<m>/<d>/rollout-*.jsonl, OpenCode to its SQLite database
# (~/.local/share/opencode/opencode.db and its -wal). A record that moved within
# the report interval means a turn is in progress. An agent blocked on a question
# writes nothing and therefore reads as idle -- intended. Homes: root plus every
# /home/* (CONSTRUCT_IDLE_AGENT_HOMES overrides, colon-separated).
AGENT_HOMES="${CONSTRUCT_IDLE_AGENT_HOMES:-}"
if [[ -z "${AGENT_HOMES}" ]]; then
  AGENT_HOMES="/root"
  for _home in /home/*; do [[ -d "${_home}" ]] && AGENT_HOMES="${AGENT_HOMES}:${_home}"; done
fi
# The interval plus a margin: a report that runs a little late must not miss the
# write that happened just before the previous one.
ACTIVITY_WINDOW=$(( INTERVAL + 30 ))

_recent_file_in() { # <dir> <find name tests...>: true when any matching file changed within the window
  local dir="$1"; shift
  [[ -d "${dir}" ]] || return 1
  find "${dir}" -type f \( "$@" \) -newermt "@$(( $(date +%s) - ACTIVITY_WINDOW ))" -print -quit 2>/dev/null | grep -q .
}

probe_agent_transcripts() {
  local home
  local -a homes
  IFS=':' read -r -a homes <<<"${AGENT_HOMES}"
  for home in "${homes[@]}"; do
    [[ -n "${home}" && -d "${home}" ]] || continue
    _recent_file_in "${home}/.claude/projects" -name '*.jsonl' && add_reason "agent-log:claude"
    _recent_file_in "${home}/.codex/sessions" -name 'rollout-*.jsonl' && add_reason "agent-log:codex"
    _recent_file_in "${home}/.local/share/opencode" -name 'opencode.db' -o -name 'opencode.db-wal' && add_reason "agent-log:opencode"
  done
  return 0
}

# (c) T3 Code has a thread at work: a run that is starting, running or waiting on
# its own background work, in a thread not waiting on the user (no pending
# question, approval or secret request) -- the GUI's "working" and "monitoring"
# states. A thread blocked on the user or stopped is not work. Read from T3's
# SQLite projections, read-only, so the live server is never disturbed. Since
# T3 Code 0.1.0 they live in statev2.sqlite; the state.sqlite it was seeded from
# (and the v1 tables copied along) stop changing then, so they are read only
# while statev2.sqlite does not exist. No python3, no database or an unreadable
# one means this probe says nothing; the transcript probe still sees the agent
# such a thread drives.
probe_t3_threads() {
  local home db count
  local -a homes
  command -v python3 >/dev/null 2>&1 || return 0
  IFS=':' read -r -a homes <<<"${AGENT_HOMES}"
  for home in "${homes[@]}"; do
    db="${home}/.t3/userdata/statev2.sqlite"
    [[ -f "${db}" ]] || db="${home}/.t3/userdata/state.sqlite"
    [[ -f "${db}" ]] || continue
    count="$(python3 - "${db}" 2>/dev/null <<'PY'
import sqlite3, sys
# A pending runtime request waits on the user, except a dynamic tool call, which
# the server is still running.
V2 = """select count(*) from orchestration_v2_projection_runs r
        join orchestration_v2_projection_threads t on t.thread_id = r.thread_id
        where r.status in ('preparing', 'starting', 'running', 'waiting')
          and t.deleted_at is null
          and not exists (select 1 from orchestration_v2_projection_runtime_requests q
                          where q.thread_id = r.thread_id and q.status = 'pending'
                            and q.kind <> 'dynamic_tool_call')
          and not exists (select 1 from orchestration_v2_projection_turn_items i
                          where i.thread_id = r.thread_id and i.run_id = r.run_id
                            and i.type = 'secret_request' and i.status = 'waiting')"""
V1 = """select count(*) from projection_thread_sessions s
        join projection_threads t on t.thread_id = s.thread_id
        where s.status = 'running' and t.deleted_at is null
          and coalesce(t.pending_user_input_count, 0) = 0
          and coalesce(t.pending_approval_count, 0) = 0"""
try:
    c = sqlite3.connect(f"file:{sys.argv[1]}?mode=ro", uri=True, timeout=2)
    print(c.execute(V2 if sys.argv[1].endswith("/statev2.sqlite") else V1).fetchone()[0])
except Exception:
    print("")
PY
)"
    if [[ "${count}" =~ ^[0-9]+$ ]] && (( count > 0 )); then
      add_reason "t3-thread-running"
      return 0
    fi
  done
  return 0
}

# (d) Provisioning is running. provision.sh writes its PID into the marker and
# removes it at the end; the PID check is what keeps a run killed mid-flight
# (dropped SSH, hard reset) from pinning the VM as busy forever.
probe_provisioning() {
  local pid
  [[ -f "${PROVISION_MARKER}" ]] || return 0
  pid="$(head -n 1 "${PROVISION_MARKER}" 2>/dev/null | tr -dc '0-9' || true)"
  if [[ -z "${pid}" ]] || [[ -d "${PROC_DIR}/${pid}" ]]; then
    add_reason "provisioning"
  fi
}

# ── reporting ────────────────────────────────────────────────────────────────

json_escape() { printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'; }

reasons_json() {
  local out="" reason
  for reason in ${REASONS[@]+"${REASONS[@]}"}; do
    out="${out}${out:+,}\"$(json_escape "${reason}")\""
  done
  printf '[%s]' "${out}"
}

read_vm_token() {
  local token
  [[ -r "${VM_TOKEN_FILE}" ]] || return 1
  token="$(head -n 1 "${VM_TOKEN_FILE}" 2>/dev/null | tr -d '\r\n' || true)"
  [[ -n "${token}" ]] || return 1
  printf '%s' "${token}"
}

post_activity() {
  local body="$1" work token status http_body
  token="$(read_vm_token)" || {
    log "no usable VM token at ${VM_TOKEN_FILE}; not reporting activity"
    return 0
  }
  work="$(mktemp -d)" || { log "cannot create a temp dir; not reporting activity"; return 0; }
  ( umask 077; printf 'Authorization: %s %s\n' "${AUTH_SCHEME}" "${token}" >"${work}/headers" )
  printf '%s' "${body}" >"${work}/request.json"
  local args=(
    --silent --show-error --fail-with-body
    --max-time "${API_TIMEOUT}"
    -H "@${work}/headers"
    -H 'Content-Type: application/json'
    -X POST
    --data-binary "@${work}/request.json"
    -o "${work}/body"
    -w '%{http_code}'
  )
  if [[ -n "${CA_FILE}" ]]; then args+=(--cacert "${CA_FILE}"); fi
  status="$("${CURL}" "${args[@]}" "${SERVICE_URL}/api/v1/vms/${INSTANCE_NAME}/activity" 2>"${work}/stderr" || true)"
  if [[ ! "${status}" =~ ^2[0-9][0-9]$ ]]; then
    http_body="$(head -c 200 "${work}/body" 2>/dev/null || true)"
    log "activity report failed (HTTP ${status:-000})${http_body:+: ${http_body}}"
    log "$(head -n 1 "${work}/stderr" 2>/dev/null || true)"
  else
    if vault_scrub_due "${work}/body"; then
      start_vault_scrub
    fi
    local trigger
    if trigger="$(backup_due "${work}/body")"; then
      start_backup "${trigger}"
    fi
    if conflicts_new "${work}/body"; then
      start_conflicts
    fi
  fi
  rm -rf "${work}"
}

# ── key vault scrubs ─────────────────────────────────────────────────────────
# The reply carries "vaultScrub": true while the host service has a scrub job
# for this VM (docs/plans/key-vault-hosted.md). `construct secret _scrub` runs
# it; a full scan can take minutes, so it is started detached and this report
# neither waits for it nor fails with it. `_scrub` holds a lock, so a start
# while the previous scrub still runs ends at once.

vault_scrub_due() {
  [[ -s "$1" ]] || return 1
  if command -v jq >/dev/null 2>&1; then
    jq -e 'type == "object" and .vaultScrub == true' "$1" >/dev/null 2>&1
  else
    grep -Eq '"vaultScrub"[[:space:]]*:[[:space:]]*true' "$1" 2>/dev/null
  fi
}

start_vault_scrub() {
  local cmd="${SCRUB_CMD}"
  if [[ -z "${cmd}" ]]; then
    # Installed next to this script (provision.sh's install_construct_cli).
    cmd="$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd)/construct"
    [[ -x "${cmd}" ]] || cmd="construct"
  fi
  # Under systemd this report is a oneshot unit, and systemd kills whatever is
  # left in a unit's cgroup when it ends: the scrub gets a transient unit of its
  # own, which also sends its output to the journal as construct-vault.
  if [[ -n "${INVOCATION_ID:-}" ]] && command -v "${SYSTEMD_RUN}" >/dev/null 2>&1; then
    "${SYSTEMD_RUN}" --quiet --no-block --collect --description="Construct key vault scrub" \
      --property=SyslogIdentifier=construct-vault -- "${cmd}" secret _scrub </dev/null >/dev/null 2>&1 \
      || log "could not start the key vault scrub (systemd-run failed)"
    return 0
  fi
  if command -v setsid >/dev/null 2>&1 && command -v logger >/dev/null 2>&1; then
    # shellcheck disable=SC2016 # $0 belongs to the inner shell
    setsid -f bash -c '"$0" secret _scrub 2>&1 | logger -t construct-vault' "${cmd}" \
      </dev/null >/dev/null 2>&1 || log "could not start the key vault scrub"
  elif command -v setsid >/dev/null 2>&1; then
    setsid -f "${cmd}" secret _scrub </dev/null >/dev/null 2>&1 || log "could not start the key vault scrub"
  else
    nohup "${cmd}" secret _scrub </dev/null >/dev/null 2>&1 &
  fi
  return 0
}

# ── config backups ───────────────────────────────────────────────────────────
# The reply carries "backupDue": true (and "backupTrigger": "scheduled" or
# "manual") when the host wants a config backup of this VM
# (docs/plans/host-config-backups.md). The host decides when; this VM never
# schedules one itself. `construct backup create` packs, encrypts and uploads,
# which takes a while, so it runs detached in a transient unit of its own, and
# only when the previous one has ended: the unit name is the guard, and the
# backup's own lock catches a run started outside systemd.

# Prints the trigger and succeeds when the reply asks for a backup.
backup_due() {
  local file="$1" trigger=""
  [[ -s "${file}" ]] || return 1
  if command -v jq >/dev/null 2>&1; then
    jq -e 'type == "object" and .backupDue == true' "${file}" >/dev/null 2>&1 || return 1
    trigger="$(jq -r 'if (.backupTrigger | type) == "string" then .backupTrigger else "" end' "${file}" 2>/dev/null || true)"
  else
    tr -d '\r\n' <"${file}" 2>/dev/null \
      | grep -Eq '^[[:space:]]*\{.*"backupDue"[[:space:]]*:[[:space:]]*true' || return 1
    trigger="$(grep -Eo '"backupTrigger"[[:space:]]*:[[:space:]]*"[a-z]*"' "${file}" 2>/dev/null \
      | head -n 1 | sed -E 's/.*"([a-z]*)"$/\1/' || true)"
  fi
  case "${trigger}" in
    scheduled|manual) ;;
    *) trigger=scheduled ;;
  esac
  printf '%s' "${trigger}"
}

start_backup() {
  local trigger="$1" cmd="${BACKUP_CMD}" state
  if [[ -z "${cmd}" ]]; then
    cmd="$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd)/construct"
    [[ -x "${cmd}" ]] || cmd="construct"
  fi
  if [[ -n "${INVOCATION_ID:-}" ]] && command -v "${SYSTEMD_RUN}" >/dev/null 2>&1; then
    state="$("${SYSTEMCTL}" is-active construct-backup 2>/dev/null || true)"
    case "${state}" in
      active|activating|deactivating|reloading|refreshing) return 0 ;;
    esac
    "${SYSTEMD_RUN}" --quiet --no-block --collect --unit construct-backup \
      --property=SyslogIdentifier=construct-backup -- "${cmd}" backup create --trigger "${trigger}" \
      </dev/null >/dev/null 2>&1 || log "could not start the config backup (systemd-run failed)"
    return 0
  fi
  if command -v setsid >/dev/null 2>&1 && command -v logger >/dev/null 2>&1; then
    # shellcheck disable=SC2016 # $0 and $1 belong to the inner shell
    setsid -f bash -c '"$0" backup create --trigger "$1" 2>&1 | logger -t construct-backup' "${cmd}" "${trigger}" \
      </dev/null >/dev/null 2>&1 || log "could not start the config backup"
  elif command -v setsid >/dev/null 2>&1; then
    setsid -f "${cmd}" backup create --trigger "${trigger}" </dev/null >/dev/null 2>&1 || log "could not start the config backup"
  else
    nohup "${cmd}" backup create --trigger "${trigger}" </dev/null >/dev/null 2>&1 &
  fi
  return 0
}

# ── project profiles ─────────────────────────────────────────────────────────
# The digest covers the profile files, the revisions this VM last saw and the
# deletion markers; when it changes, the host reads the folder over SSH and
# takes direct edits from it (design 9.3).

projects_digest() {
  (
    cd "${PROJECTS_STORE}" || exit 0
    { find . -maxdepth 1 -type f -name '*.json' ! -name '.*'
      find ./.state -maxdepth 1 -type f -name '*.rev' 2>/dev/null
      find ./.deleted -maxdepth 1 -type f 2>/dev/null
    } | LC_ALL=C sort | while IFS= read -r f; do
      printf '%s %s\n' "${f}" "$(sha256sum <"${f}" | cut -d ' ' -f 1)"
    done
  ) | sha256sum | cut -d ' ' -f 1
}

# The reply lists open conflicts this VM's edits are part of; an agent is started
# once per conflict (`construct project conflicts --start` keeps a marker each).
conflicts_new() {
  local file="$1" id
  [[ -s "${file}" ]] && command -v jq >/dev/null 2>&1 || return 1
  while IFS= read -r id; do
    [[ "${id}" =~ ^conflict:[0-9a-f]+$ ]] || continue
    [[ -e "${PROJECTS_STORE}/.state/conflicts/${id#conflict:}.started" ]] || return 0
  done < <(jq -r 'if type == "object" and (.conflicts | type) == "array" then .conflicts[].id // empty else empty end' "${file}" 2>/dev/null)
  return 1
}

start_conflicts() {
  local cmd="${CONFLICTS_CMD}"
  if [[ -z "${cmd}" ]]; then
    cmd="$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd)/construct"
    [[ -x "${cmd}" ]] || cmd="construct"
  fi
  if [[ -n "${INVOCATION_ID:-}" ]] && command -v "${SYSTEMD_RUN}" >/dev/null 2>&1; then
    "${SYSTEMD_RUN}" --quiet --no-block --collect --property=SyslogIdentifier=construct-profile-conflict \
      -- "${cmd}" project conflicts --start </dev/null >/dev/null 2>&1 \
      || log "could not start the profile conflict agent (systemd-run failed)"
    return 0
  fi
  if command -v setsid >/dev/null 2>&1; then
    setsid -f "${cmd}" project conflicts --start </dev/null >/dev/null 2>&1 || log "could not start the profile conflict agent"
  else
    nohup "${cmd}" project conflicts --start </dev/null >/dev/null 2>&1 &
  fi
  return 0
}

main() {
  probe_ssh_sessions
  probe_agent_transcripts
  probe_t3_threads
  probe_provisioning

  local busy="false"
  (( ${#REASONS[@]} > 0 )) && busy="true"
  # Only an idle report needs to identify the live sockets the host should discount.
  if [[ "${busy}" == false ]]; then REASONS=("${WATCHES[@]}"); fi
  local body
  local digest=""
  [[ -d "${PROJECTS_STORE}" ]] && digest=",\"projectsDigest\":\"$(projects_digest)\""
  body="{\"busy\":${busy},\"reasons\":$(reasons_json)${digest}}"

  if [[ "${DRY_RUN}" == "true" ]]; then
    printf '%s\n' "${body}"
    return 0
  fi
  post_activity "${body}"
}

main "$@"
exit 0
