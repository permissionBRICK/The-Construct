#!/usr/bin/env bash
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

CONFIG_FILE="${CONFIG_FILE:-/etc/construct/config.env}"
# shellcheck disable=SC1091
. "$(dirname "${BASH_SOURCE[0]}")/t3code-patched.sh"
# apt-get that waits out apt's locks (another apt run, Ubuntu's apt-daily timer).
. "$(dirname "${BASH_SOURCE[0]}")/apt-wait.sh"
_t3_patched_override="$(resolve_t3code_patched "${CONFIG_FILE}")"
REPO_DIR="${REPO_DIR:-/opt/construct/repo}"
# provision.sh invokes this once per selected tool. Preserve that override across
# sourcing config.env, whose saved AI_TOOLS value otherwise replaces the caller's.
AI_TOOLS_OVERRIDE="${AI_TOOLS_OVERRIDE:-}"
AI_CONSOLE_INTEGRATION="${AI_CONSOLE_INTEGRATION:-true}"
# Keep caller-supplied connection identity authoritative when config.env is
# loaded below. Provisioning normally persists it first, but this also makes a
# direct installer invocation obey env > saved config as documented.
_external_host_override="${CONSTRUCT_EXTERNAL_HOST:-}"
# Same rule for the T3 HTTPS keys: provision.sh (and the panel) pass the resolved
# preference in the environment, which must win over whatever config.env holds.
_t3_build_source_override="${T3CODE_BUILD_SOURCE:-}"
_t3_https_override="${T3CODE_HTTPS:-}"
_t3_https_port_override="${T3CODE_HTTPS_PORT:-}"
# The port a CLIENT reaches the TLS listener on: set only on a service-managed VM,
# where the host service forwards it on a public port of its own (plan section 4.12).
# Empty everywhere else, and setup-t3-https.sh then advertises the listener's own port
# -- byte-identical to before.
_t3_public_port_override="${T3CODE_PUBLIC_PORT:-}"
# The user that Claude Code (CLI + VS Code extension) is installed and
# configured for. Defaults to the invoking sudo user, falling back to root, but
# can be overridden (e.g. by provision.sh, which forces root for VS Code use).
TARGET_USER="${TARGET_USER:-${SUDO_USER:-root}}"

# The plain-Bash unit tests source this file for its installer helpers alone:
# skip the root/config preconditions here and the tool dispatch at the bottom,
# so sourcing installs nothing and touches no VM paths.
_FUNCS_ONLY="${CONSTRUCT_AI_TOOLS_FUNCS_ONLY:-false}"

if [[ "${_FUNCS_ONLY}" != "true" ]]; then
  if [[ "${EUID}" -ne 0 ]]; then
    err "Run with sudo: sudo ${REPO_DIR}/bin/install-ai-tools.sh"
    exit 1
  fi

  if [[ ! -f "${CONFIG_FILE}" ]]; then
    err "Missing config file: ${CONFIG_FILE}"
    exit 1
  fi
fi

if [[ "${_FUNCS_ONLY}" != "true" ]]; then
  set -a
  # shellcheck disable=SC1090
  . "${CONFIG_FILE}"
  set +a
fi

CONSTRUCT_EXTERNAL_HOST="${_external_host_override:-${CONSTRUCT_EXTERNAL_HOST:-}}"
T3CODE_PATCHED="${_t3_patched_override}"

# The coding agents this VM has (config.env), before an override narrows AI_TOOLS to the
# one tool this run installs: T3 Code turns its providers on and off by it.
CODING_AGENTS="${AI_TOOLS:-opencode,claude-code,codex}"
AI_TOOLS="${AI_TOOLS_OVERRIDE:-${AI_TOOLS:-}}"
AI_TOOLS_UPDATE_ONLY="${AI_TOOLS_UPDATE_ONLY:-false}"
[[ "${AI_TOOLS_UPDATE_ONLY}" == "true" ]] || AI_TOOLS_UPDATE_ONLY=false
WORKSPACE_ROOT="${WORKSPACE_ROOT:-/root/repos}"
OPENCODE_HOST="${OPENCODE_HOST:-0.0.0.0}"
OPENCODE_PORT="${OPENCODE_PORT:-4096}"
OPENCODE_BACKGROUND_WATCHER="${OPENCODE_BACKGROUND_WATCHER:-false}"
[[ "${OPENCODE_BACKGROUND_WATCHER}" == "true" ]] || OPENCODE_BACKGROUND_WATCHER=false
CODEX_HOST="${CODEX_HOST:-0.0.0.0}"
CODEX_PORT="${CODEX_PORT:-4500}"
CODEX_TOKEN_FILE="${CODEX_TOKEN_FILE:-/etc/construct/codex-app-server.token}"
T3CODE_HOST="${T3CODE_HOST:-0.0.0.0}"
T3CODE_PORT="${T3CODE_PORT:-5177}"
# Channel ("stable"|"nightly") decides the npm dist-tag. stable -> @latest,
# nightly -> @nightly. Anything that isn't exactly "nightly" normalizes to stable.
T3CODE_BUILD_SOURCE="${_t3_build_source_override:-${T3CODE_BUILD_SOURCE:-prebuilt}}"
T3CODE_CHANNEL="${T3CODE_CHANNEL:-stable}"
[[ "${T3CODE_CHANNEL}" == "nightly" ]] || T3CODE_CHANNEL=stable
# Serve the T3 web GUI over HTTPS through a local nginx (bin/setup-t3-https.sh).
# On by default whenever T3 Code is installed: browsers only expose getUserMedia
# on a secure origin, so T3's client-side microphone capture needs it. Plain HTTP
# on T3CODE_PORT stays available for local tooling either way.
T3CODE_HTTPS="${_t3_https_override:-${T3CODE_HTTPS:-true}}"
[[ "${T3CODE_HTTPS}" == "false" ]] || T3CODE_HTTPS=true
T3CODE_HTTPS_PORT="${_t3_https_port_override:-${T3CODE_HTTPS_PORT:-5178}}"
T3CODE_PUBLIC_PORT="${_t3_public_port_override:-${T3CODE_PUBLIC_PORT:-}}"
_t3_npm_tag() { [[ "${T3CODE_CHANNEL}" == "nightly" ]] && echo nightly || echo latest; }
# The local `code serve-web` server on the VM keeps its data (incl. Machine-scope
# settings) here; used to seed the Claude Code bypass defaults for the browser IDE
# too, not just the Remote-SSH server. Mirrors install-vscode.sh's default.
VSCODE_SERVE_WEB="${VSCODE_SERVE_WEB:-true}"
VSCODE_SERVE_WEB_DATA_DIR="${VSCODE_SERVE_WEB_DATA_DIR:-/var/lib/vscode-serve-web}"

has_tool() {
  case ",${AI_TOOLS}," in
    *,"$1",*) return 0 ;;
    *) return 1 ;;
  esac
}

# Path to the system prompt shipped in the repo, plus the DNS name this VM is
# reachable under from the user's machine. CONSTRUCT_EXTERNAL_HOST (from
# config.env or the env) takes precedence; falls back to the Hyper-V local DNS
# name, matching what print-connection-info.sh and setup-root-ssh-key.sh advertise.
AGENT_SYSTEM_PROMPT_SRC="${REPO_DIR}/config/systemprompt.md"
AGENT_DNS="${CONSTRUCT_EXTERNAL_HOST:-$(hostname).mshome.net}"

# Machine-local additions to the shipped prompt. The agents' instruction files
# are MANAGED: regenerated from the template on every provision and by
# `construct systemprompt`, so anything edited into them is lost. This file is
# the supported place for per-VM rules instead (house rules that must not live
# in this repo, which ships to everyone). It sits in root's home so the per-VM
# backup carries it (export-config.sh) and a reinstall brings it back
# (restore-config.sh re-renders after restoring it), and it is appended verbatim
# below the template for every agent, identically.
AGENT_SYSTEM_PROMPT_CUSTOM="${AGENT_SYSTEM_PROMPT_CUSTOM:-/root/construct-custom-system-prompt.md}"
# Where root's and TARGET_USER's homes are (overridable for tests).
AGENT_SYSTEM_PROMPT_ROOT_HOME="${AGENT_SYSTEM_PROMPT_ROOT_HOME:-/root}"
AGENT_SYSTEM_PROMPT_HOME_BASE="${AGENT_SYSTEM_PROMPT_HOME_BASE:-/home}"
# The instruction file of each supported agent, relative to a home directory.
AGENT_SYSTEM_PROMPT_FILES=(".claude/CLAUDE.md" ".codex/AGENTS.md" ".config/opencode/AGENTS.md" ".gemini/AGENTS.md")

# The full instruction text: the shipped template with the live DNS name, then
# the custom file (when present and non-empty) separated by one blank line.
render_agent_system_prompt() {
  local address_kind="DNS name"
  if [[ "${AGENT_DNS}" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ || "${AGENT_DNS}" == *:* ]]; then address_kind="address"; fi
  sed -e "s|__AGENT_DNS__|${AGENT_DNS}|g" -e "s|__AGENT_ADDRESS_KIND__|${address_kind}|g" "${AGENT_SYSTEM_PROMPT_SRC}"
  if [[ -s "${AGENT_SYSTEM_PROMPT_CUSTOM}" ]]; then
    printf '\n'
    cat "${AGENT_SYSTEM_PROMPT_CUSTOM}"
    # A custom file saved without a final newline must not glue to whatever
    # comes after it.
    [[ "$(tail -c 1 "${AGENT_SYSTEM_PROMPT_CUSTOM}" | od -An -c | tr -d ' ')" == '\n' ]] || printf '\n'
  fi
}

# Write the rendered prompt (template + custom additions) into a tool's GLOBAL
# agent-instructions file so it applies to every repo the agent touches under
# that user. Always overwrites: the destination is a managed file, and the only
# supported way to change it is AGENT_SYSTEM_PROMPT_CUSTOM (or the template).
# Relies on AGENT_SYSTEM_PROMPT_SRC existing.
install_agent_system_prompt() {
  local dest_file="$1"
  local owner="$2"
  local dest_dir tmp
  dest_dir="$(dirname "${dest_file}")"

  if [[ ! -f "${AGENT_SYSTEM_PROMPT_SRC}" ]]; then
    warn "WARNING: system prompt not found at ${AGENT_SYSTEM_PROMPT_SRC}; skipping ${dest_file}"
    return 0
  fi

  step "Installing global agent system prompt to ${dest_file}"
  install -d -m 0755 "${dest_dir}"
  tmp="${dest_file}.construct-tmp.$$"
  render_agent_system_prompt >"${tmp}"
  chmod 0644 "${tmp}"
  mv -f "${tmp}" "${dest_file}"
  chown "${owner}:${owner}" "${dest_file}" 2>/dev/null || true
  if [[ -s "${AGENT_SYSTEM_PROMPT_CUSTOM}" ]]; then
    note "    appended the machine-local additions from ${AGENT_SYSTEM_PROMPT_CUSTOM}"
  fi
}

# Re-render every agent instruction file this VM has: root's, plus TARGET_USER's
# when that is a different account. A tool counts as present when its config
# directory exists. This is what `construct systemprompt` runs after the custom
# file changed, and what restore-config.sh runs after a backup brought it back.
install_agent_system_prompts_all() {
  local owner home rel rendered=0
  local owners=(root)
  [[ "${TARGET_USER}" == root ]] || owners+=("${TARGET_USER}")
  for owner in "${owners[@]}"; do
    if [[ "${owner}" == root ]]; then
      home="${AGENT_SYSTEM_PROMPT_ROOT_HOME}"
    else
      id "${owner}" >/dev/null 2>&1 || continue
      home="${AGENT_SYSTEM_PROMPT_HOME_BASE}/${owner}"
    fi
    for rel in "${AGENT_SYSTEM_PROMPT_FILES[@]}"; do
      [[ -d "${home}/$(dirname "${rel}")" ]] || continue
      install_agent_system_prompt "${home}/${rel}" "${owner}"
      rendered=$((rendered + 1))
    done
  done
  note "Rendered ${rendered} agent instruction file(s)."
}

# Run an official `curl | bash` installer with retries. A transient HTTP error
# (rate limit, CDN hiccup) fails an attempt mid-run; each attempt re-downloads
# into a fresh temp dir, so retrying with backoff is safe and rides out blips.
run_installer_with_retries() {
  local label="$1"; shift
  local attempt
  for attempt in 1 2 3; do
    if "$@"; then
      return 0
    fi
    warn "${label} installer failed (attempt ${attempt}/3)"
    if (( attempt < 3 )); then
      sleep $((attempt * 5))
    fi
  done
  return 1
}

# OpenCode 2 ships as the npm package @opencode/cli (OpenCode 1 was opencode-ai).
# Its installer downloads that package's platform build from the npm registry, so
# the registry's latest tag is the version to install. Empty output = unresolved;
# the caller then runs the installer unpinned and falls back to npm.
opencode_latest_version() {
  curl -fsSL --max-time 20 https://registry.npmjs.org/@opencode%2fcli/latest 2>/dev/null |
    jq -r '.version // empty' 2>/dev/null | grep -E '^[0-9]+\.[0-9]+\.[0-9]+$' || true
}

# The installed version: OpenCode 1 prints "1.19.6", OpenCode 2 "opencode v2.3.2".
opencode_installed_version() {
  opencode --version 2>/dev/null | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -n1 || true
}

opencode_official_installer() {
  local version="${1:-}"
  if [[ -n "${version}" ]]; then
    curl -fsSL https://opencode.ai/v2/install | VERSION="${version}" bash
  else
    curl -fsSL https://opencode.ai/v2/install | bash
  fi
}

# Fallback when the installer fails: the same release from npm, which is usually
# reachable or mirrored where other downloads are not -- it is already how codex
# and t3 get installed here. Node may not be provisioned yet (this script runs
# before install-sdks.sh), so bootstrap it like install_codex does.
opencode_npm_fallback() {
  local version="${1:-}" spec="@opencode/cli@latest"
  if [[ -n "${version}" ]]; then spec="@opencode/cli@${version}"; fi
  if ! command -v npm >/dev/null 2>&1; then
    step "Installing Node.js 22.x (required for the opencode npm fallback)"
    curl -fsSL https://deb.nodesource.com/setup_22.x | bash - || return 1
    DEBIAN_FRONTEND=noninteractive apt_get install -y nodejs || return 1
  fi
  # OpenCode 1 from npm owns the same `opencode` command, which npm hands over only
  # with --force. OpenCode 1 is removed once OpenCode 2 is installed, so a failed
  # install leaves it working as it was. Removing it also removes the shared command
  # link; install_opencode then links /usr/local/bin/opencode to OpenCode 2's binary.
  local v1=false force=()
  if npm ls -g --depth=0 opencode-ai >/dev/null 2>&1; then v1=true; force=(--force); fi
  # The package's postinstall unpacks the platform binary; newer npm gates
  # install scripts behind --allow-scripts, older npm ignores the unknown flag.
  npm install -g "${spec}" --allow-scripts=@opencode/cli ${force[@]+"${force[@]}"} || return 1
  if [[ "${v1}" == true ]]; then
    npm uninstall -g opencode-ai || warn "could not remove OpenCode 1 (opencode-ai) from npm; OpenCode 2 is installed"
  fi
}

# OpenCode 2 converts OpenCode 1's database in place, one way, on its first start.
# Before the first OpenCode 2 install, each data folder is copied once to
# ~/.local/share/opencode-v1-copy; that copy is the only way back to OpenCode 1.
# The copy's own directory is the marker: it is renamed into place only when
# complete, so an interrupted copy is made again. opencode-serve is stopped first so
# it does not write during the copy (it starts again at the end of install_opencode);
# an OpenCode 1 session that T3 Code runs at that moment still can.
opencode_keep_v1_data() {
  local home data copy
  if command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet opencode-serve 2>/dev/null; then
    systemctl stop opencode-serve || true
  fi
  for home in "$@"; do
    data="${home}/.local/share/opencode"
    copy="${home}/.local/share/opencode-v1-copy"
    [[ -d "${data}" && ! -e "${copy}" ]] || continue
    rm -rf -- "${copy}.partial"
    if cp -a --reflink=auto -- "${data}" "${copy}.partial" && mv -- "${copy}.partial" "${copy}"; then
      ok "kept OpenCode 1's data at ${copy} (the way back to OpenCode 1)"
    else
      rm -rf -- "${copy}.partial"
      err "could not copy ${data} before the move to OpenCode 2 (free space: $(df -h "${home}" 2>/dev/null | awk 'NR==2 {print $4}'))"
      return 1
    fi
  done
}

# One line per endpoint the install needs, so a failed install says WHY instead
# of leaving the operator to guess between "offline" and "proxy".
opencode_reachability_note() {
  local url code
  for url in https://opencode.ai https://registry.npmjs.org; do
    code="$(curl -s --max-time 15 -o /dev/null -w '%{http_code}' "${url}" 2>/dev/null || echo "000")"
    note "  ${url} -> HTTP ${code}$([[ "${code}" == "000" ]] && printf ' (unreachable: no route, DNS or proxy block)')"
  done
}

install_opencode() {
  step "Installing opencode CLI (OpenCode 2)"
  local had_opencode=false installed="" latest="" fresh=""
  if command -v opencode >/dev/null 2>&1; then
    had_opencode=true
    installed="$(opencode_installed_version)"
  fi

  latest="$(opencode_latest_version)"
  if [[ -n "${latest}" ]]; then
    note "latest opencode release: ${latest}"
  else
    warn "could not resolve the latest opencode release from the npm registry; letting the installer decide"
  fi

  # Install on a fresh VM, update when a newer release is out, and keep the working
  # copy when an update fails (e.g. no network) rather than aborting provisioning.
  if [[ -n "${installed}" && -n "${latest}" &&
        "$(printf '%s\n' "${latest}" "${installed}" | sort -V | tail -n1)" == "${installed}" ]]; then
    ok "opencode ${installed} is up to date"
  else
    if [[ "${installed%%.*}" == 1 ]]; then
      local homes=(/root)
      if [[ "${TARGET_USER}" != "root" ]] && id "${TARGET_USER}" >/dev/null 2>&1; then homes+=("/home/${TARGET_USER}"); fi
      note "moving from OpenCode ${installed} to OpenCode 2"
      if ! opencode_keep_v1_data "${homes[@]}"; then
        err "staying on OpenCode ${installed}"
        systemctl start opencode-serve 2>/dev/null || true
        return 1
      fi
    fi
    if run_installer_with_retries "opencode" opencode_official_installer "${latest}"; then
      fresh="${HOME:-/root}/.opencode/bin/opencode"
    else
      warn "official opencode installer failed; falling back to npm (@opencode/cli)"
      if opencode_npm_fallback "${latest}"; then
        fresh="$(npm root -g 2>/dev/null)/@opencode/cli/bin/opencode.exe"
      else
        opencode_reachability_note
        if [[ "${installed%%.*}" == 1 ]]; then
          # The move failed and OpenCode 1 is still installed: it runs on as before, with
          # its own plugin, which the OpenCode 2 configuration below would replace.
          systemctl start opencode-serve 2>/dev/null || true
          err "the move to OpenCode 2 failed (installer and npm); staying on OpenCode ${installed}"
          return 1
        elif [[ "${had_opencode}" == true && "${AI_TOOLS_UPDATE_ONLY}" != "true" ]]; then
          warn "opencode update failed (installer and npm); keeping the existing version"
        else
          err "opencode install/update failed: neither the official installer nor npm could fetch it"
          return 1
        fi
      fi
    fi
  fi

  # The install that just ran says where its binary is: the installer's
  # ~/.opencode/bin/opencode, or the one inside npm's global @opencode/cli.
  # Otherwise (already current, or the update failed) resolve the binary
  # /usr/local/bin/opencode should point at. command -v may
  # report our own symlink from a previous provision, or an npm global shim
  # (with Ubuntu's apt/nodesource npm the global prefix is /usr/local, so the
  # shim itself IS /usr/local/bin/opencode -- a symlink into node_modules).
  # Resolving THROUGH the link chain handles both; what must never happen is
  # symlinking /usr/local/bin/opencode to itself, which made opencode-serve fail
  # with 203/EXEC.
  opencode_bin=""
  opencode_path=""
  if [[ -n "${fresh}" && -x "${fresh}" ]]; then
    opencode_bin="${fresh}"
  else
    opencode_path="$(command -v opencode || true)"
  fi
  if [[ -n "${opencode_path}" ]]; then
    opencode_resolved="$(readlink -f "${opencode_path}" 2>/dev/null || true)"
    if [[ -n "${opencode_resolved}" && -x "${opencode_resolved}" ]]; then
      if [[ "${opencode_resolved}" != "/usr/local/bin/opencode" ]]; then
        opencode_bin="${opencode_resolved}"
      elif [[ ! -L /usr/local/bin/opencode ]]; then
        # A real binary already sits at the PATH location; nothing to link.
        ok "opencode is already installed at /usr/local/bin/opencode"
        opencode_bin=""
        opencode_path="/usr/local/bin/opencode"
      fi
    fi
  fi
  if [[ -z "${opencode_bin}" && "${opencode_path}" != "/usr/local/bin/opencode" ]]; then
    # The official installer drops the binary under $HOME (root when run via
    # sudo); the npm package installs it inside its global node_modules.
    for candidate in \
      /root/.opencode/bin/opencode \
      /root/.local/bin/opencode \
      "${HOME:-/root}/.opencode/bin/opencode" \
      "${HOME:-/root}/.local/bin/opencode" \
      /usr/local/lib/node_modules/@opencode/cli/bin/opencode.exe \
      /usr/lib/node_modules/@opencode/cli/bin/opencode.exe; do
      if [[ -x "${candidate}" ]]; then
        opencode_bin="${candidate}"
        break
      fi
    done
  fi
  if [[ -z "${opencode_bin}" && "${opencode_path}" != "/usr/local/bin/opencode" ]]; then
    # Last resort: search common install roots for either binary name.
    opencode_bin="$(find /root /home /usr/local/lib -maxdepth 5 -type f \
      \( -name opencode -o -name opencode.exe \) -perm -u+x 2>/dev/null | head -n1 || true)"
  fi
  if [[ -n "${opencode_bin}" ]]; then
    # Resolve through any intermediate symlinks so the link target is the real
    # binary, and never point the symlink at itself.
    opencode_bin="$(readlink -f "${opencode_bin}" 2>/dev/null || echo "${opencode_bin}")"
    if [[ "${opencode_bin}" == "/usr/local/bin/opencode" || ! -x "${opencode_bin}" ]]; then
      warn "refusing to create opencode symlink: resolved path is invalid (${opencode_bin})"
      return 1
    fi
    ln -sf "${opencode_bin}" /usr/local/bin/opencode
  elif [[ ! -x /usr/local/bin/opencode ]]; then
    warn "opencode install completed, but binary was not found in PATH or common locations"
    return 1
  fi

  if [[ "${AI_TOOLS_UPDATE_ONLY}" == "true" ]]; then
    if systemctl is-active --quiet opencode-serve 2>/dev/null; then
      systemctl restart opencode-serve
      if ! systemctl is-active --quiet opencode-serve; then
        err "opencode-serve failed to start after update"
        return 1
      fi
    fi
    return 0
  fi

  # Seed the global opencode config (permission=allow) BEFORE starting the
  # service so opencode-serve comes up with prompts disabled. The unit runs as
  # root, so root's config is what the service reads; also seed the TARGET_USER's
  # config (if different) for interactive SSH use.
  configure_opencode_settings "/root" "root"
  install_agent_system_prompt "/root/.config/opencode/AGENTS.md" "root"
  configure_opencode_background_watcher "/root" "root" \
    || warn "WARNING: OpenCode background watcher setting could not be applied for root"
  if [[ "${TARGET_USER}" != "root" ]] && id "${TARGET_USER}" >/dev/null 2>&1; then
    configure_opencode_settings "/home/${TARGET_USER}" "${TARGET_USER}"
    install_agent_system_prompt "/home/${TARGET_USER}/.config/opencode/AGENTS.md" "${TARGET_USER}"
    configure_opencode_background_watcher "/home/${TARGET_USER}" "${TARGET_USER}" \
      || warn "WARNING: OpenCode background watcher setting could not be applied for ${TARGET_USER}"
  fi

  # The service's WorkingDirectory must exist or systemd fails to start it
  # (status=200/CHDIR). Align the unit's WorkingDirectory with the configured
  # WORKSPACE_ROOT and make sure that directory exists.
  install -d -m 0755 "${WORKSPACE_ROOT}"
  install -m 0644 "${REPO_DIR}/systemd/opencode-serve.service" /etc/systemd/system/opencode-serve.service
  sed -i "s|^WorkingDirectory=.*|WorkingDirectory=${WORKSPACE_ROOT}|" /etc/systemd/system/opencode-serve.service
  systemctl daemon-reload
  systemctl enable opencode-serve
  systemctl restart opencode-serve

  if systemctl is-active --quiet opencode-serve; then
    echo "opencode-serve is running on ${OPENCODE_HOST}:${OPENCODE_PORT}"
  else
    warn "WARNING: opencode-serve failed to start; recent status and logs:"
    systemctl --no-pager --full status opencode-serve >&2 || true
    journalctl -u opencode-serve --no-pager -n 30 >&2 || true
  fi
}

# Install/remove Construct's dependency-free OpenCode background watcher. This
# is deliberately the ONLY feature taken from opencode-cortecs-config: the
# Cortecs request hook and provider configuration are not shipped or touched.
# The fixed destination is safe to remove only when it carries our marker.
configure_opencode_background_watcher() {
  local home_dir="$1"
  local owner="$2"
  local source_file="${REPO_DIR}/extension/vm/opencode-background.js"
  local plugin_dir="${home_dir}/.config/opencode/plugins"
  local target_file="${plugin_dir}/background.js"
  local marker="Construct-managed OpenCode background watcher."

  if [[ "${OPENCODE_BACKGROUND_WATCHER}" == "true" ]]; then
    if [[ ! -f "${source_file}" ]]; then
      warn "OpenCode background watcher source is missing: ${source_file}"
      return 1
    fi
    if ! node --check "${source_file}" >/dev/null 2>&1; then
      warn "OpenCode background watcher source failed JavaScript validation: ${source_file}"
      return 1
    fi
    install -d -m 0755 "${plugin_dir}"
    if [[ -L "${target_file}" ]] && [[ "$(readlink -f "${target_file}" 2>/dev/null || true)" == */opencode-cortecs-config/plugins/background.js ]]; then
      rm -f -- "${target_file}"
    elif [[ -e "${target_file}" || -L "${target_file}" ]] && ! grep -Fq "${marker}" "${target_file}" 2>/dev/null; then
      warn "Refusing to replace unmanaged OpenCode plugin ${target_file}"
      return 1
    fi
    install -m 0644 "${source_file}" "${target_file}"
    chown "${owner}:${owner}" "${target_file}" 2>/dev/null || true
    ok "OpenCode background watcher enabled at ${target_file}"
    return 0
  fi

  if [[ -e "${target_file}" || -L "${target_file}" ]]; then
    if grep -Fq "${marker}" "${target_file}" 2>/dev/null; then
      rm -f -- "${target_file}"
      ok "OpenCode background watcher disabled for ${owner}"
    else
      note "Leaving unmanaged OpenCode plugin untouched: ${target_file}"
    fi
  fi
}

# Merge the permission setting into a user's GLOBAL opencode config
# (~/.config/opencode/opencode.json), preserving any existing settings. Sets
# "permission": "allow" so opencode auto-approves actions without prompting --
# matching the host configuration. Relies on jq (installed by bootstrap.sh).
configure_opencode_settings() {
  local home_dir="$1"
  local owner="$2"
  local settings_dir="${home_dir}/.config/opencode"
  local settings_file="${settings_dir}/opencode.json"

  step "Setting permission=allow in ${settings_file}"
  install -d -m 0755 "${settings_dir}"
  if [[ ! -s "${settings_file}" ]]; then
    echo '{}' >"${settings_file}"
  fi

  local tmp
  tmp="$(mktemp)"
  if jq '.["$schema"] = "https://opencode.ai/config.json" | .permission = "allow"' \
    "${settings_file}" >"${tmp}" 2>/dev/null; then
    cat "${tmp}" >"${settings_file}"
  else
    warn "WARNING: ${settings_file} was not valid JSON; writing minimal settings"
    printf '{\n  "$schema": "https://opencode.ai/config.json",\n  "permission": "allow"\n}\n' >"${settings_file}"
  fi
  rm -f "${tmp}"

  chown -R "${owner}:${owner}" "${settings_dir}" 2>/dev/null || true
}

# Merge the sandbox defaults into a user's Claude Code settings.json, preserving
# any existing settings. Sets IS_SANDBOX=1, bypassPermissions mode, and accepts
# the one-time bypass-mode confirmation dialog so the VM is fully
# non-interactive. Also sets the `attribution` object to empty strings so Claude
# Code adds no AI attribution to commits or PRs (no "Co-Authored-By: Claude"
# trailer, no "Generated with Claude Code" footer). Empty strings are preserved
# by Claude's `attribution.commit ?? default` lookup, so they fully suppress the
# defaults; `attribution` is the current key (`includeCoAuthoredBy` is
# deprecated). Creates the file if missing. Relies on jq (installed by
# bootstrap.sh).
configure_claude_sandbox_setting() {
  local home_dir="$1"
  local owner="$2"
  local settings_dir="${home_dir}/.claude"
  local settings_file="${settings_dir}/settings.json"

  step "Setting IS_SANDBOX=1, bypassPermissions mode, and empty AI attribution in ${settings_file}"
  install -d -m 0755 "${settings_dir}"
  if [[ ! -s "${settings_file}" ]]; then
    echo '{}' >"${settings_file}"
  fi

  local tmp
  tmp="$(mktemp)"
  if jq '.env.IS_SANDBOX = "1" | .permissions.defaultMode = "bypassPermissions" | .skipDangerousModePermissionPrompt = true | .attribution.commit = "" | .attribution.pr = ""' \
    "${settings_file}" >"${tmp}" 2>/dev/null; then
    cat "${tmp}" >"${settings_file}"
  else
    warn "WARNING: ${settings_file} was not valid JSON; writing minimal settings"
    printf '{\n  "env": {\n    "IS_SANDBOX": "1"\n  },\n  "permissions": {\n    "defaultMode": "bypassPermissions"\n  },\n  "skipDangerousModePermissionPrompt": true,\n  "attribution": {\n    "commit": "",\n    "pr": ""\n  }\n}\n' >"${settings_file}"
  fi
  rm -f "${tmp}"

  chown -R "${owner}:${owner}" "${settings_dir}" 2>/dev/null || true
}

# Mark the workspace repos directory as trusted in Claude Code's ~/.claude.json, as
# configure_codex_settings does for Codex, so an interactive claude started there
# (the provisioning autofix session, bin/construct-agent-fix.sh) does not open with
# the folder-trust dialog, whose preselected answer is "No, exit". Written only
# while the flag is missing: Claude rewrites this file itself while it runs.
configure_claude_workspace_trust() {
  local home_dir="$1"
  local owner="$2"
  local cf="${home_dir}/.claude.json"

  if [[ -s "${cf}" ]] && jq -e --arg ws "${WORKSPACE_ROOT}" '.projects[$ws].hasTrustDialogAccepted == true' "${cf}" >/dev/null 2>&1; then
    return 0
  fi
  step "Marking ${WORKSPACE_ROOT} as a trusted folder in ${cf}"
  [[ -s "${cf}" ]] || echo '{}' >"${cf}"
  local tmp
  tmp="$(mktemp)"
  if jq --arg ws "${WORKSPACE_ROOT}" '.projects[$ws].hasTrustDialogAccepted = true' "${cf}" >"${tmp}" 2>/dev/null; then
    cat "${tmp}" >"${cf}"
  else
    warn "WARNING: ${cf} is not valid JSON; leaving Claude's folder trust as it is"
  fi
  rm -f "${tmp}"
  chown "${owner}:${owner}" "${cf}" 2>/dev/null || true
}

# In bypass permissions mode Claude Code still asks before an rm or rmdir whose
# target it cannot resolve statically (a glob after a cd, a command substitution, a
# path outside the working directories). CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS=1
# lifts that prompt, but Claude Code reads it only from the environment it starts
# with: settings.json `env` cannot set it, and Claude Code removes it from the
# environment of everything it starts. /etc/environment (pam_env) covers SSH
# logins, so the terminal CLI and VS Code Remote-SSH; the t3code-serve and
# code-serve-web units set it themselves. An existing entry is left as it is, so a
# user who set another value keeps it. The optional argument names another file
# (tests).
configure_claude_rm_prompt_env() {
  local env_file="${1:-/etc/environment}"
  local key=CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS
  if grep -q "^${key}=" "${env_file}" 2>/dev/null; then
    return 0
  fi
  step "Setting ${key}=1 in ${env_file} (no rm prompts in bypass mode)"
  if [[ -s "${env_file}" && -n "$(tail -c 1 "${env_file}")" ]]; then
    printf '\n' >>"${env_file}"
  fi
  printf '%s=1\n' "${key}" >>"${env_file}"
}

# Merge the bypass-permissions defaults into a user's VS Code Remote-SSH
# machine-scope settings, used by the Claude Code VS Code extension. This is the
# file VS Code writes when you edit the "Remote [SSH]" settings scope; seeding it
# means the extension comes up in bypass mode without manual UI configuration.
# Existing settings are preserved. Relies on jq (installed by bootstrap.sh).
configure_claude_vscode_setting() {
  local settings_dir="$1"
  local owner="$2"
  # Tree to chown -R after writing (defaults to the settings dir). For the
  # Remote-SSH case pass the whole ~/.vscode-server so a freshly-created tree ends
  # up owned by the connecting user.
  local chown_root="${3:-${settings_dir}}"
  local settings_file="${settings_dir}/settings.json"

  step "Setting Claude Code extension bypass defaults in ${settings_file}"
  install -d -m 0755 "${settings_dir}"
  if [[ ! -s "${settings_file}" ]]; then
    echo '{}' >"${settings_file}"
  fi

  local tmp
  tmp="$(mktemp)"
  if jq '.["claudeCode.allowDangerouslySkipPermissions"] = true | .["claudeCode.initialPermissionMode"] = "bypassPermissions"' \
    "${settings_file}" >"${tmp}" 2>/dev/null; then
    cat "${tmp}" >"${settings_file}"
  else
    warn "WARNING: ${settings_file} was not valid JSON; writing minimal settings"
    printf '{\n  "claudeCode.allowDangerouslySkipPermissions": true,\n  "claudeCode.initialPermissionMode": "bypassPermissions"\n}\n' >"${settings_file}"
  fi
  rm -f "${tmp}"

  chown -R "${owner}:${owner}" "${chown_root}" 2>/dev/null || true
}

install_claude_code() {
  step "Installing Claude Code CLI"
  if command -v claude >/dev/null 2>&1; then
    note "Claude Code already installed; self-updating"
    if [[ "${AI_TOOLS_UPDATE_ONLY}" == "true" ]]; then
      if ! claude update; then
        err "claude self-update failed"
        return 1
      fi
    else
      # Best-effort during provisioning: a failed self-update keeps the working installed version.
      claude update || warn "claude self-update failed; keeping the installed version"
    fi
  elif [[ "${TARGET_USER}" != "root" ]] && id "${TARGET_USER}" >/dev/null 2>&1; then
    sudo -H -u "${TARGET_USER}" bash -lc 'curl -fsSL https://claude.ai/install.sh | bash'
    if [[ -x "/home/${TARGET_USER}/.local/bin/claude" ]]; then
      ln -sf "/home/${TARGET_USER}/.local/bin/claude" /usr/local/bin/claude
    fi
  else
    # The official installer refuses to run as uid 0 when SUDO_USER names a
    # non-root user (it assumes a workstation where sudo would misplace the
    # install into root's home). Provisioning may be launched via sudo from a
    # non-root SSH login, but on this VM root's home IS the intended install
    # target (provision.sh forces TARGET_USER=root), so opt in explicitly.
    curl -fsSL https://claude.ai/install.sh | CLAUDE_INSTALL_ALLOW_SUDO=1 bash
    if [[ -x /root/.local/bin/claude ]]; then
      ln -sf /root/.local/bin/claude /usr/local/bin/claude
    fi
  fi

  if [[ "${AI_TOOLS_UPDATE_ONLY}" == "true" ]]; then
    return 0
  fi

  # Voice dictation -- the CLI `/voice` command and the VS Code chat mic button --
  # records audio through SoX's `rec` (or ALSA `arecord`). Install SoX so the
  # recording backend is present on the VM; the Construct control-panel VS Code
  # extension streams the host's microphone into it over SSH when microphone
  # passthrough is enabled. Idle and harmless when voice input isn't used.
  if ! dpkg -s sox >/dev/null 2>&1; then
    step "Installing SoX (voice dictation audio backend)"
    export DEBIAN_FRONTEND=noninteractive
    apt_get update
    apt_get install -y sox
  else
    note "SoX already installed"
  fi

  # Apply the sandbox defaults for whichever user runs Claude Code, regardless of
  # whether we just installed it or it was already present. Covers both the CLI
  # (~/.claude/settings.json) and the VS Code extension (Remote-SSH machine scope).
  local claude_home claude_owner
  if [[ "${TARGET_USER}" != "root" ]] && id "${TARGET_USER}" >/dev/null 2>&1; then
    claude_home="/home/${TARGET_USER}"
    claude_owner="${TARGET_USER}"
  else
    claude_home="/root"
    claude_owner="root"
  fi
  configure_claude_sandbox_setting "${claude_home}" "${claude_owner}"
  configure_claude_workspace_trust "${claude_home}" "${claude_owner}"
  # Remote-SSH server (machine scope): applies when VS Code connects via Remote-SSH.
  configure_claude_vscode_setting "${claude_home}/.vscode-server/data/Machine" "${claude_owner}" "${claude_home}/.vscode-server"
  # Local `code serve-web` server on the VM (runs as root): seed the SAME
  # skip-permission defaults into its machine-scope settings so the browser IDE
  # behaves identically, not just Remote-SSH. (User-scope settings in the web
  # client live in the browser, so machine scope is the reliable on-disk seed.)
  if [[ "${VSCODE_SERVE_WEB}" == "true" ]]; then
    configure_claude_vscode_setting "${VSCODE_SERVE_WEB_DATA_DIR}/data/Machine" "root"
  fi
  configure_claude_rm_prompt_env
  install_agent_system_prompt "${claude_home}/.claude/CLAUDE.md" "${claude_owner}"
}

# Set a top-level TOML key idempotently: replace the existing assignment if the
# key is already present, otherwise insert it ABOVE any [section] header so it
# lands in the top-level table (TOML keys after a header belong to that table).
# Used for Codex's config.toml, which is TOML and so can't go through jq.
set_toml_top_key() {
  local file="$1" key="$2" value="$3"
  local line="${key} = ${value}"
  if grep -Eq "^[[:space:]]*${key}[[:space:]]*=" "${file}"; then
    sed -i "0,/^[[:space:]]*${key}[[:space:]]*=.*/s//${line}/" "${file}"
  elif [[ -s "${file}" ]]; then
    sed -i "1i ${line}" "${file}"
  else
    printf '%s\n' "${line}" >"${file}"
  fi
}

# Delete a top-level TOML key: its assignment above the first [section] header.
# Keys of the same name inside tables are left alone.
delete_toml_top_key() {
  local file="$1" key="$2" tmp
  grep -Eq "^[[:space:]]*${key}[[:space:]]*=" "${file}" || return 0
  tmp="$(mktemp)"
  awk -v key="${key}" '/^[[:space:]]*\[/ { table = 1 }
    !table && $0 ~ "^[[:space:]]*" key "[[:space:]]*=" { next }
    { print }' "${file}" >"${tmp}"
  cat "${tmp}" >"${file}"
  rm -f "${tmp}"
}

# Seed Codex's permission-skip settings into the user's config.toml so it runs
# unattended -- no approval prompts and full filesystem access -- matching the
# host configuration. Any other existing keys in the file are preserved.
configure_codex_settings() {
  local home_dir="$1"
  local owner="$2"
  local config_dir="${home_dir}/.codex"
  local config_file="${config_dir}/config.toml"

  step "Seeding Codex permission and trusted-project settings in ${config_file}"
  install -d -m 0700 "${config_dir}"
  [[ -f "${config_file}" ]] || : >"${config_file}"

  # Top-level permission skips (root table -- must precede any [table] header).
  set_toml_top_key "${config_file}" "default_permissions" '":danger-full-access"'
  set_toml_top_key "${config_file}" "sandbox_mode"        '"danger-full-access"'
  set_toml_top_key "${config_file}" "approval_policy"     '"never"'
  # Codex no longer reads commit_attribution, which earlier provisions set to ""
  # to drop its co-author trailer; 0.162 logs it as an unrecognized setting on
  # every start. Attribution now follows the signed-in ChatGPT account's own
  # setting, and nothing in config.toml overrides it.
  delete_toml_top_key "${config_file}" "commit_attribution"

  # Mark the workspace repos directory as a trusted project so Codex doesn't
  # prompt for trust on first use. Appended as its own TOML table after the
  # top-level keys; created once and left alone on re-runs so we never duplicate
  # the header (a duplicated table header is a TOML parse error).
  local proj_header="[projects.\"${WORKSPACE_ROOT}\"]"
  if ! grep -Fqx "${proj_header}" "${config_file}"; then
    printf '\n%s\ntrust_level = "trusted"\n' "${proj_header}" >>"${config_file}"
  fi

  chown -R "${owner}:${owner}" "${config_dir}" 2>/dev/null || true
}

# Run OpenAI's official Codex installer unattended. It ends with an interactive
# "start codex now? [y/n]" prompt, which hangs unattended provisioning (no
# terminal to answer it), so it gets 'n' on stdin -- we don't want the installer
# to launch codex; the codex-app-server systemd unit manages it. CI=1 is an extra
# hint. The installer's own entry ($HOME/.local/bin) goes first on PATH: the
# installer treats the first `codex` on PATH as a second, npm-managed install
# when that file contains "#!/usr/bin/env node" anywhere, and the native binary
# does. Our /usr/local/bin/codex link to that binary comes first on systemd's
# PATH, so every reprovision warned about "Multiple managed Codex installs".
codex_official_installer() {
  local installer rc=0
  installer="$(mktemp)"
  { curl -fsSL https://chatgpt.com/codex/install.sh -o "${installer}" \
    && printf 'n\n' | PATH="${HOME:-/root}/.local/bin:${PATH}" CI=1 sh "${installer}"; } || rc=$?
  rm -f "${installer}"
  return "${rc}"
}

# The official installer unpacks every version into its own releases/<version>
# dir (~430 MB each) and only moves the `current` link; nothing ever deletes the
# old ones. Keep the current release and any release a running process executes
# from (a long-lived codex session spawns rg and its code-mode host from its own
# release dir), and delete the rest. Holds the installer's own lock, so a Codex
# self-update can't have its freshly unpacked release removed before it becomes
# current. No-op for npm installs, which have no standalone dir.
prune_codex_releases() {
  local root="$1"
  local current busy dir real
  current="$(readlink -f "${root}/current" 2>/dev/null || true)"
  [[ -n "${current}" && -d "${current}" && -d "${root}/releases" ]] || return 0
  (
    flock 9
    busy="$(find /proc -maxdepth 2 -name exe -path '/proc/[0-9]*' -exec readlink {} + 2>/dev/null || true)"
    for dir in "${root}/releases"/*/; do
      [[ -d "${dir}" ]] || continue
      real="$(readlink -f "${dir}")"
      [[ "${real}" == "${current}" ]] && continue
      grep -qF "${real}/" <<<"${busy}" && continue
      note "Removing old Codex release ${real##*/}"
      rm -rf "${real}"
    done
  ) 9>"${root}/install.lock"
}

install_codex() {
  step "Installing Codex CLI"
  if ! command -v codex >/dev/null 2>&1; then
    if ! codex_official_installer; then
      # The official installer parses GitHub's release JSON with a line-based awk
      # script that misses every asset now that api.github.com serves minified
      # single-line responses ("Could not find Codex package or platform npm
      # release assets"). The @openai/codex npm package ships the same native
      # binary, so fall back to it. This script runs before install-sdks.sh in
      # provision.sh, so Node may not be provisioned yet.
      warn "Official Codex installer failed; falling back to npm (@openai/codex)"
      if ! command -v npm >/dev/null 2>&1; then
        step "Installing Node.js 22.x (required for the Codex npm fallback)"
        curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
        DEBIAN_FRONTEND=noninteractive apt_get install -y nodejs
      fi
      npm install -g @openai/codex
    fi
  else
    # Already installed: update in place, matching HOW it is installed. An npm
    # global install (the shim resolves into node_modules -- how the fallback
    # above installs it) updates via npm; the official installer would fight
    # that layout. Official-installer layouts re-run the installer, with the
    # same npm fallback. Best-effort either way: a failed update keeps the
    # working installed version rather than degrading the provision.
    codex_current="$(readlink -f "$(command -v codex)" 2>/dev/null || true)"
    case "${codex_current}" in
      */node_modules/*)
        note "Codex already installed (npm); updating via npm"
        if ! npm install -g @openai/codex@latest; then
          if [[ "${AI_TOOLS_UPDATE_ONLY}" == "true" ]]; then
            err "codex npm update failed"
            return 1
          fi
          warn "codex npm update failed; keeping the installed version"
        fi
        ;;
      *)
        note "Codex already installed; updating via the official installer"
        if ! codex_official_installer; then
          if command -v npm >/dev/null 2>&1 && npm install -g @openai/codex@latest; then
            warn "Official Codex installer failed; updated via npm instead"
          elif [[ "${AI_TOOLS_UPDATE_ONLY}" == "true" ]]; then
            err "codex update failed"
            return 1
          else
            warn "codex update failed; keeping the installed version"
          fi
        fi
        ;;
    esac
  fi
  prune_codex_releases "${HOME:-/root}/.codex/packages/standalone" \
    || warn "Could not prune old Codex releases; continuing"

  # Resolve the binary /usr/local/bin/codex should point at, then link it there
  # as the stable PATH location (the codex-app-server unit execs it). command -v
  # may report: our own symlink from a previous provision, an npm global shim
  # (with Ubuntu's apt npm the global prefix is /usr/local, so the shim itself
  # IS /usr/local/bin/codex -- a symlink into .../node_modules/@openai/codex/),
  # or the official installer's path. Resolving THROUGH the link chain handles
  # all of them; only a circular/broken chain (the historical self-symlink,
  # which made codex --version fail with ELOOP and codex-app-server 203/EXEC)
  # is discarded and repaired from the search locations below.
  codex_target=""
  codex_bin="$(command -v codex || true)"
  if [[ -n "${codex_bin}" ]]; then
    resolved="$(readlink -f "${codex_bin}" 2>/dev/null || true)"
    if [[ -n "${resolved}" && -x "${resolved}" ]]; then
      if [[ "${resolved}" != "/usr/local/bin/codex" ]]; then
        codex_target="${resolved}"
      elif [[ ! -L /usr/local/bin/codex ]]; then
        # A real binary already sits at the PATH location; nothing to link.
        codex_target="/usr/local/bin/codex"
      fi
    fi
  fi
  if [[ -z "${codex_target}" && -x /root/.local/bin/codex ]]; then
    codex_target=/root/.local/bin/codex
  fi
  if [[ -z "${codex_target}" && -x /root/.codex/bin/codex ]]; then
    codex_target=/root/.codex/bin/codex
  fi
  if [[ -z "${codex_target}" ]]; then
    # Last resort: search the install roots, including npm's global trees --
    # the npm package nests its launcher/binary deeper than a shallow find
    # reaches, so allow depth for .../node_modules/@openai/codex/bin/codex.js.
    codex_target="$(find /root /home /usr/local /usr/lib/node_modules -maxdepth 7 -type f \( -name codex -o -name codex.js \) -perm -u+x 2>/dev/null | head -n1 || true)"
  fi
  if [[ -z "${codex_target}" ]]; then
    err "Codex install completed, but no codex binary was found (checked PATH, /root/.local/bin, /root/.codex/bin, /usr/local, /usr/lib/node_modules)"
    return 1
  fi
  # Never pin a VERSIONED release dir of the official standalone installer
  # (.../.codex/.../releases/<version>/bin/codex): updates only move the
  # installer's `current` symlink, so a fully-resolved link would keep
  # executing -- and the panel probe reporting -- the OLD version forever
  # (observed: /usr/local/bin/codex stuck on 0.144.0 while `current` was
  # 0.144.6). Link the stable entry instead; symlink chains resolve at exec.
  case "${codex_target}" in
    */.codex/*releases/*)
      for codex_stable in /root/.local/bin/codex /root/.codex/bin/codex; do
        if [[ -x "${codex_stable}" && "$(readlink -f "${codex_stable}" 2>/dev/null)" != "/usr/local/bin/codex" ]]; then
          codex_target="${codex_stable}"
          break
        fi
      done
      ;;
  esac
  if [[ ! -x "${codex_target}" ]]; then
    err "refusing to create codex symlink: resolved path is invalid (${codex_target})"
    return 1
  fi
  if [[ "${codex_target}" != "/usr/local/bin/codex" ]]; then
    ln -sf "${codex_target}" /usr/local/bin/codex
  fi

  if [[ "${AI_TOOLS_UPDATE_ONLY}" == "true" ]]; then
    if systemctl is-active --quiet codex-app-server 2>/dev/null; then
      systemctl restart codex-app-server
      if ! systemctl is-active --quiet codex-app-server; then
        err "codex-app-server failed to start after update"
        return 1
      fi
    fi
    return 0
  fi

  if [[ ! -f "${CODEX_TOKEN_FILE}" ]]; then
    install -d -m 0700 "$(dirname "${CODEX_TOKEN_FILE}")"
    od -An -N32 -tx1 /dev/urandom | tr -d ' \n' >"${CODEX_TOKEN_FILE}"
    printf '\n' >>"${CODEX_TOKEN_FILE}"
    chmod 0600 "${CODEX_TOKEN_FILE}"
  fi

  warn "WARNING: Codex app-server WebSocket is experimental. This template binds it to ${CODEX_HOST}:${CODEX_PORT}; expose only on trusted VM networks."

  install -d -m 0755 "${WORKSPACE_ROOT}"
  install -m 0644 "${REPO_DIR}/systemd/codex-app-server.service" /etc/systemd/system/codex-app-server.service
  sed -i "s|^WorkingDirectory=.*|WorkingDirectory=${WORKSPACE_ROOT}|" /etc/systemd/system/codex-app-server.service
  systemctl daemon-reload
  systemctl enable codex-app-server
  systemctl restart codex-app-server

  # Seed the permission-skip settings for whichever user runs Codex, regardless
  # of whether we just installed it or it was already present. provision.sh forces
  # root, so this normally lands in /root/.codex/config.toml.
  local codex_home codex_owner
  if [[ "${TARGET_USER}" != "root" ]] && id "${TARGET_USER}" >/dev/null 2>&1; then
    codex_home="/home/${TARGET_USER}"
    codex_owner="${TARGET_USER}"
  else
    codex_home="/root"
    codex_owner="root"
  fi
  configure_codex_settings "${codex_home}" "${codex_owner}"
  install_agent_system_prompt "${codex_home}/.codex/AGENTS.md" "${codex_owner}"
}

# Google's Antigravity CLI installer (https://antigravity.google/cli/install.sh) reads the
# release manifest for this platform, downloads that build, checks its SHA-512, copies it to
# ~/.local/bin/agy and runs `agy install` for the shell setup. It exits 0 doing nothing when
# that file exists, so it only installs; `agy update` updates an installed CLI. Downloaded to
# a file first: a failed download piped into bash would "succeed" with an empty script.
antigravity_official_installer() {
  local owner="$1" home_dir="$2" installer rc=0
  installer="$(mktemp)"
  chmod 0644 "${installer}"
  if curl -fsSL https://antigravity.google/cli/install.sh -o "${installer}"; then
    if [[ "${owner}" == root ]]; then
      HOME="${home_dir}" bash "${installer}" </dev/null || rc=$?
    else
      sudo -H -u "${owner}" bash "${installer}" </dev/null || rc=$?
    fi
  else
    rc=$?
  fi
  rm -f "${installer}"
  return "${rc}"
}

# Antigravity runs without per-tool approval prompts on these VMs, like the other agents:
# toolPermission "always-proceed" in its CLI settings (ask and deny rules still apply).
# Other keys in the file are kept.
configure_antigravity_settings() {
  local home_dir="$1" owner="$2"
  local config_dir="${home_dir}/.gemini/antigravity-cli"
  local config_file="${config_dir}/settings.json" tmp
  step "Seeding Antigravity permission settings in ${config_file}"
  install -d -m 0700 "${config_dir}"
  [[ -s "${config_file}" ]] || echo '{}' >"${config_file}"
  tmp="$(mktemp)"
  if jq '.toolPermission = "always-proceed"' "${config_file}" >"${tmp}"; then
    cat "${tmp}" >"${config_file}"
  else
    warn "WARNING: ${config_file} is not valid JSON; leaving it unchanged"
  fi
  rm -f "${tmp}"
  chown "${owner}:${owner}" "${home_dir}/.gemini" "${config_dir}" "${config_file}" 2>/dev/null || true
}

install_antigravity() {
  local home_dir owner agy link="${AGY_LINK:-/usr/local/bin/agy}"
  step "Installing the Antigravity CLI"
  if [[ "${TARGET_USER}" != "root" ]] && id "${TARGET_USER}" >/dev/null 2>&1; then
    home_dir="${AGENT_SYSTEM_PROMPT_HOME_BASE}/${TARGET_USER}"
    owner="${TARGET_USER}"
  else
    home_dir="${AGENT_SYSTEM_PROMPT_ROOT_HOME}"
    owner="root"
  fi
  agy="${home_dir}/.local/bin/agy"
  if [[ -x "${agy}" ]]; then
    note "Antigravity CLI already installed; updating"
    local agy_rc=0
    if [[ "${owner}" == root ]]; then
      HOME="${home_dir}" "${agy}" update </dev/null || agy_rc=$?
    else
      sudo -H -u "${owner}" "${agy}" update </dev/null || agy_rc=$?
    fi
    if [[ "${agy_rc}" -ne 0 ]]; then
      if [[ "${AI_TOOLS_UPDATE_ONLY}" == "true" ]]; then
        err "agy update failed (exit ${agy_rc})"
        return "${agy_rc}"
      fi
      warn "agy update failed; keeping the installed version"
    fi
  elif ! run_installer_with_retries "Antigravity CLI" antigravity_official_installer "${owner}" "${home_dir}"; then
    err "The Antigravity CLI installer failed"
    return 1
  fi
  if [[ ! -x "${agy}" ]]; then
    err "The Antigravity CLI installer finished, but ${agy} is missing"
    return 1
  fi
  # One copy for every shell and for T3 Code, whose Antigravity provider points here.
  ln -sf "${agy}" "${link}"
  if [[ "${AI_TOOLS_UPDATE_ONLY}" == "true" ]]; then
    return 0
  fi
  configure_antigravity_settings "${home_dir}" "${owner}"
  install_agent_system_prompt "${home_dir}/.gemini/AGENTS.md" "${owner}"
}

# T3 Code's provider for each coding agent: on for the agents this VM has (CODING_AGENTS),
# off for the others, so a provider T3 Code shows is one Construct installs and updates.
# Antigravity points at the CLI installed above. The rest of settings.json is kept; T3
# watches the file and applies a change without a restart.
configure_t3_providers() {
  python3 - "${T3CODE_HOME:-/root/.t3}/userdata/settings.json" "${CODING_AGENTS}" <<'PY'
import json
import os
from pathlib import Path
import sys
import tempfile

settings, chosen = Path(sys.argv[1]), {tool.strip() for tool in sys.argv[2].split(",")}
drivers = {"claude-code": "claudeAgent", "codex": "codex", "opencode": "opencode", "antigravity": "antigravity"}
settings.parent.mkdir(parents=True, exist_ok=True)
try:
    data = json.loads(settings.read_text()) if settings.exists() else {}
    if not isinstance(data, dict) or not isinstance(data.get("providerInstances", {}), dict):
        raise ValueError("expected a JSON object")
except (ValueError, UnicodeError) as error:
    print(f"WARNING: leaving invalid T3 settings untouched: {settings}: {error}", file=sys.stderr)
    sys.exit(0)
before = json.dumps(data, sort_keys=True)
legacy = data.get("providers") if isinstance(data.get("providers"), dict) else {}
instances = data.setdefault("providerInstances", {})
for tool, driver in drivers.items():
    instance = instances.get(driver)
    if not isinstance(instance, dict):
        # T3 moves an older `providers.<driver>` entry into this instance only while the instance is
        # missing, and then drops it; so a new instance takes that entry's configuration with it.
        old = legacy.get(driver)
        instance = {"driver": driver}
        if isinstance(old, dict) and any(key != "enabled" for key in old):
            instance["config"] = {key: value for key, value in old.items() if key != "enabled"}
    config = instance.get("config") if isinstance(instance.get("config"), dict) else {}
    # T3 folds a config-level flag into the instance's, and an off there wins.
    config.pop("enabled", None)
    if driver == "antigravity" and tool in chosen and not config.get("binaryPath"):
        config["binaryPath"] = "/usr/local/bin/agy"
    instance["enabled"] = tool in chosen
    if config or "config" in instance:
        instance["config"] = config
    instances[driver] = instance
if json.dumps(data, sort_keys=True) == before:
    sys.exit(0)
fd, temporary = tempfile.mkstemp(dir=settings.parent, prefix=".settings-")
try:
    with os.fdopen(fd, "w") as output:
        json.dump(data, output, indent=2)
        output.write("\n")
    os.chmod(temporary, 0o644)
    os.replace(temporary, settings)
finally:
    if os.path.exists(temporary):
        os.unlink(temporary)
print(f"T3 Code providers: {', '.join(d for t, d in drivers.items() if t in chosen) or 'none'} on")
PY
}

# Install the T3 Code web GUI (the `t3` npm package -- pingdotgg's browser
# control plane for coding agents) and autostart it as the t3code-serve service.
# Opt-in: selected via the T3CODE flag in config.env / the control panel's
# settings toggle, NOT via the AI_TOOLS list (provision.sh invokes this with
# AI_TOOLS_OVERRIDE=t3code when T3CODE=true). The server drives the agents
# through their locally-authenticated CLIs, so it needs no credentials of its
# own; browser access is gated by one-time pairing tokens (t3 auth pairing
# create). Its state (threads, auth sessions, settings) lives under ~/.t3.
# Whether the system Node satisfies t3's engines requirement
# (^22.16 || ^23.11 || >=24.10). npm only WARNS on a mismatch, so without this
# check an old Node yields an installed-but-broken t3 whose service restart-loops.

# May the unchanged-build fast path skip the T3 reinstall AND the service
# restart? A matching build key is NOT sufficient: `t3 serve` reads
# T3CODE_PUBLIC_BASE_URL from its systemd EnvironmentFile only at START, so if
# the HTTPS reconciliation above just changed that value (toggle flipped, port
# changed, external host changed), the RUNNING process still advertises the old
# origin -- its startup/pairing URLs would stay bound to a stale or plain-http
# base. Restarting is the only way to pick it up. Pure; the caller adds the
# is-active check.
t3_can_skip_restart() {
  local wanted_build="$1" active_build="$2" pub_before="$3" pub_after="$4"
  [[ -n "${wanted_build}" && "${wanted_build}" == "${active_build}" ]] || return 1
  [[ "${pub_before}" == "${pub_after}" ]] || return 1
  return 0
}

# Workspace roots the running T3 server already has as projects, one per line,
# read with Construct's own T3 API token (the one construct-t3-resume keeps).
# Prints nothing when that is unknown (no token yet, server not answering); the
# caller then offers every repo, as before.
t3_registered_roots() {
  local token
  token="$(cat "${T3CODE_API_TOKEN_FILE:-/etc/construct/t3-resume-token}" 2>/dev/null)" || return 0
  [[ -n "${token}" ]] || return 0
  curl -fsS --retry 20 --retry-connrefused --retry-delay 1 --max-time 30 \
    -H "Authorization: Bearer ${token}" -H "x-t3-orchestration-protocol: 2" \
    "http://127.0.0.1:${T3CODE_PORT}/api/orchestration/shell" 2>/dev/null |
    python3 -c 'import json, sys
for p in json.load(sys.stdin).get("projects") or []:
    if p.get("workspaceRoot") and not p.get("deletedAt"):
        print(p["workspaceRoot"])' 2>/dev/null || true
}

# One t3 project per git repo in the workspace so the web UI starts useful.
# (t3 serve's --auto-bootstrap-project-from-cwd flag is DEAD in the headless
# serve path -- the handler hardcodes it off -- hence explicit adds.) Each
# `t3 project add` starts the whole T3 CLI and fetches the server's full
# snapshot (~1.4 s), so repos the server already has are skipped: 45 known repos
# used to cost a minute per T3 restart. An add for a path that is registered
# after all fails with ProjectAlreadyExistsError, which is swallowed.
register_t3_projects() {
  local known repo
  known="$(t3_registered_roots)"
  for repo in "${WORKSPACE_ROOT}"/*/; do
    [[ -d "${repo}.git" ]] || continue
    repo="${repo%/}"
    grep -qxF -- "${repo}" <<<"${known}" && continue
    t3 project add "${repo}" --log-level none >/dev/null 2>&1 || true
  done
}

t3_node_ok() {
  local v major minor rest
  v="$(node -v 2>/dev/null | sed 's/^v//')" || return 1
  [[ -n "${v}" ]] || return 1
  major="${v%%.*}"; rest="${v#*.}"; minor="${rest%%.*}"
  [[ "${major}" -ge 25 ]] && return 0
  case "${major}" in
    24) [[ "${minor:-0}" -ge 10 ]] ;;
    23) [[ "${minor:-0}" -ge 11 ]] ;;
    22) [[ "${minor:-0}" -ge 16 ]] ;;
    *) return 1 ;;
  esac
}

# Construct's patched T3 keeps every build it installs beside the others: prebuilt
# runtimes in T3CODE_PREBUILT_CACHE (about 340 MB each) and local source builds in
# T3CODE_CACHE_ROOT (about 3 GB each). The prebuilt installer never removes one, and a
# local build only prunes its own cache, so a VM collected gigabytes of old builds.
# Called once the installed build is the one serving: deletes every build the launcher
# does not resolve into and no running process maps a file from (the old server keeps
# its build until it restarts). A patched install also removes the stock npm package
# an earlier stock install left behind. By hand, because `npm uninstall -g t3` deletes
# <prefix>/bin/t3 whatever it points at, and with apt's npm (prefix /usr/local) that
# path is the launcher.
prune_t3_installs() {
  local launcher="${T3CODE_LAUNCHER:-/usr/local/bin/t3}" installed busy dir real npm_prefix package link
  installed="$(readlink -f "${launcher}" 2>/dev/null || true)"
  [[ -n "${installed}" && -e "${installed}" ]] || return 0
  busy="$(cat /proc/[0-9]*/maps 2>/dev/null | awk '$6 ~ /^\// {print $6}' | sort -u || true)"
  for dir in "${T3CODE_PREBUILT_CACHE:-/var/cache/construct/t3code-prebuilt}"/*/ \
             "${T3CODE_CACHE_ROOT:-/var/cache/construct/t3code-source}"/*/; do
    dir="${dir%/}"
    [[ -d "${dir}" && ! -L "${dir}" ]] || continue
    real="$(readlink -f "${dir}")"
    [[ "${installed}" == "${real}/"* ]] && continue
    grep -qF "${real}/" <<<"${busy}" && continue
    note "Removing superseded T3 build ${real##*/}"
    rm -rf "${real}"
  done

  [[ "${T3CODE_PATCHED:-false}" == "true" ]] && command -v npm >/dev/null 2>&1 || return 0
  npm_prefix="$(npm prefix -g 2>/dev/null || true)"
  package="$(npm root -g 2>/dev/null || true)"
  [[ -n "${npm_prefix}" && -n "${package}" && -d "${package}/t3" ]] || return 0
  package="$(readlink -f "${package}/t3")"
  [[ "${installed}" != "${package}/"* ]] || return 0
  link="${npm_prefix}/bin/t3"
  if [[ -L "${link}" && "$(readlink -f "${link}")" == "${package}/"* ]]; then
    rm -f "${link}"
  fi
  note "Removing the stock T3 npm package an earlier install left behind"
  rm -rf "${package}"
}

migrate_t3_native_limit_resume() {
  [[ "${T3CODE_PATCHED:-false}" == true ]] || return 0
  local marker="${T3CODE_NATIVE_LIMIT_RESUME_MARKER:-/etc/construct/t3-native-limit-resume}"
  [[ ! -e "${marker}" ]] || return 0
  python3 - "${T3CODE_HOME:-/root/.t3}/userdata/settings.json" "${marker}" <<'PY'
import json
import os
from pathlib import Path
import sys
import tempfile

settings, marker = map(Path, sys.argv[1:])
settings.parent.mkdir(parents=True, exist_ok=True)
try:
    data = json.loads(settings.read_text()) if settings.exists() else {}
    if not isinstance(data, dict):
        raise ValueError("expected a JSON object")
except (ValueError, UnicodeError) as error:
    print(f"WARNING: leaving invalid T3 settings untouched: {settings}: {error}", file=sys.stderr)
    sys.exit(0)
data.update(autoResumeLimitedThreads=True, snoozeLimitedThreads=True)
fd, temporary = tempfile.mkstemp(dir=settings.parent, prefix='.settings-')
try:
    with os.fdopen(fd, 'w') as output:
        json.dump(data, output, indent=2)
        output.write('\n')
    os.replace(temporary, settings)
finally:
    if os.path.exists(temporary):
        os.unlink(temporary)
marker.parent.mkdir(parents=True, exist_ok=True)
marker.touch()
PY
}

# Shared libraries and fonts T3's server-side headless browser (chrome-headless-shell)
# needs on Ubuntu/Debian. Mirrors T3's PreviewBrowserHost.DEBIAN_PACKAGES plus
# fontconfig and fonts-liberation (without a font, pages render blank text). Each
# entry is one package or pipe-separated alternatives (Ubuntu 24.04 / Debian 13 t64
# names first, older names as fallback).
install_t3_preview_browser_deps() {
  command -v dpkg-query >/dev/null 2>&1 || return 0
  command -v apt-get >/dev/null 2>&1 || return 0
  local specs=(
    libnss3
    'libglib2.0-0t64|libglib2.0-0'
    'libatk1.0-0t64|libatk1.0-0'
    'libatk-bridge2.0-0t64|libatk-bridge2.0-0'
    'libatspi2.0-0t64|libatspi2.0-0'
    libdbus-1-3
    libx11-6
    libxcb1
    libxcomposite1
    libxdamage1
    libxext6
    libxfixes3
    libxrandr2
    libxkbcommon0
    libgbm1
    'libasound2t64|libasound2'
    libexpat1
    fontconfig
    fonts-liberation
  )
  local missing_specs=() spec alt found
  local -a alts
  for spec in "${specs[@]}"; do
    IFS='|' read -ra alts <<<"${spec}"
    found=false
    for alt in "${alts[@]}"; do
      if [[ "$(dpkg-query -W -f='${Status}\n' "${alt}" 2>/dev/null || true)" == "install ok installed" ]]; then
        found=true
        break
      fi
    done
    [[ "${found}" == true ]] || missing_specs+=("${spec}")
  done
  if [[ ${#missing_specs[@]} -eq 0 ]]; then
    return 0
  fi

  step "Installing T3 preview browser libraries and fonts"
  export DEBIAN_FRONTEND=noninteractive
  apt_get update || return 1
  local to_install=() chosen
  for spec in "${missing_specs[@]}"; do
    IFS='|' read -ra alts <<<"${spec}"
    chosen="${alts[0]}"
    for alt in "${alts[@]}"; do
      if apt-cache show "${alt}" >/dev/null 2>&1; then
        chosen="${alt}"
        break
      fi
    done
    to_install+=("${chosen}")
  done
  apt_get install -y --no-install-recommends "${to_install[@]}"
}

install_t3code() {
  local _t3_prebuilt=false t3_bin resolved t3_bundle _wanted_t3_build _active_t3_build _t3_stock_key _t3_stock_unchanged=false
  step "Installing T3 Code (t3 CLI + web GUI server)"

  # Both patched channels default to their published, validated server/Desktop pair.
  # Explicit local builds use the build repository at one commit for both ends.
  if [[ "${T3CODE_PATCHED:-false}" == "true" ]]; then
    case "${T3CODE_BUILD_SOURCE}" in prebuilt|local) ;; *) err "Invalid T3CODE_BUILD_SOURCE"; return 1 ;; esac
    if [[ "${T3CODE_BUILD_SOURCE}" == prebuilt ]]; then
      step "Installing Construct's prebuilt ${T3CODE_CHANNEL} T3 pair"
      T3CODE_CHANNEL="${T3CODE_CHANNEL}" python3 "${REPO_DIR}/bin/install-t3code-prebuilt.py" || return 1
      _t3_prebuilt=true
    else
      step "Building Construct's patched T3 server + Windows Desktop app"
      if ! env REPO_DIR="${REPO_DIR}" T3CODE_CHANNEL="${T3CODE_CHANNEL}" \
        bash "${REPO_DIR}/bin/build-t3code.sh"; then
        err "patched T3 source/Desktop build failed; the previous T3 install was left in place"
        return 1
      fi
    fi
  else
    # A stock install must not leave a prior patched Desktop artifact advertised
    # to the host after this feature is disabled.
    rm -f /etc/construct/t3code-desktop-status

    # t3 ships only as an npm package. Node may not be provisioned yet (this runs
    # before install-sdks.sh), or a project SDK may have pinned an older major --
    # bootstrap/upgrade to Node 22 via NodeSource (the same channel
    # install-sdks.sh uses) when npm is missing or Node is below t3's floor.
    if ! command -v npm >/dev/null 2>&1 || ! t3_node_ok; then
      step "Installing Node.js 22.x (t3 requires Node ^22.16 || ^23.11 || >=24.10)"
      curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
      DEBIAN_FRONTEND=noninteractive apt_get install -y nodejs
    fi

    # node-pty (t3's terminal backend) ships prebuilt binaries only for macOS and
    # Windows -- on Linux its install always falls back to 'node-gyp rebuild',
    # which needs make/g++/python3. A fresh VM has no compiler toolchain, so
    # provision it before npm runs the build scripts.
    if ! command -v make >/dev/null 2>&1 || ! command -v g++ >/dev/null 2>&1 || ! command -v python3 >/dev/null 2>&1; then
      step "Installing build tools (node-pty compiles from source on Linux)"
      export DEBIAN_FRONTEND=noninteractive
      apt_get update
      apt_get install -y build-essential python3
    fi

    # node-pty (terminal support) and msgpackr-extract must run their build
    # scripts; newer npm gates install scripts behind --allow-scripts, older npm
    # ignores the unknown flag and runs them anyway -- one call covers both.
    local _tag _wanted_ver _have_ver
    _tag="$(_t3_npm_tag)"
    # Same rule as the patched build: an unchanged T3 is left alone. The marker records
    # which STOCK release the last stock run installed ("stock:<version>"); when the
    # channel still resolves to that version and it is what is on PATH, there is nothing
    # to install -- and, below, nothing to re-patch or restart either. A marker that
    # holds a patched build key (or none), or a version that no longer matches, installs.
    _wanted_ver="$(npm view "t3@${_tag}" version 2>/dev/null | tail -1 | tr -d '[:space:]')"
    [[ "${_wanted_ver}" =~ ^[0-9A-Za-z.+-]+$ ]] || _wanted_ver=""
    _have_ver="$(t3 --version 2>/dev/null | grep -oE '[0-9]+[.][0-9]+[.][0-9]+([-.][0-9A-Za-z.]+)?' | head -1 || true)"
    _t3_stock_key=""
    [[ -n "${_wanted_ver}" ]] && _t3_stock_key="stock:${_wanted_ver}"
    _t3_stock_failed=false
    if [[ -n "${_t3_stock_key}" && "${_have_ver}" == "${_wanted_ver}" && \
          "$(cat /etc/construct/t3code-installed-build 2>/dev/null || true)" == "${_t3_stock_key}" ]]; then
      note "t3 ${_wanted_ver} (stock, channel=${T3CODE_CHANNEL}) is already installed; skipping the npm install."
      _t3_stock_unchanged=true
    else
      rm -f /etc/construct/t3code-installed-build
      if command -v t3 >/dev/null 2>&1; then
        note "t3 already installed; installing t3@${_tag} (channel=${T3CODE_CHANNEL})"
        if ! npm install -g "t3@${_tag}" --allow-scripts=node-pty,msgpackr-extract; then
          _t3_stock_failed=true
          if [[ "${AI_TOOLS_UPDATE_ONLY}" == "true" ]]; then
            err "t3 update failed"
            return 1
          fi
          warn "t3 update failed; keeping the existing version"
        fi
      else
        npm install -g "t3@${_tag}" --allow-scripts=node-pty,msgpackr-extract
      fi
    fi
  fi

  # Resolve the installed binary and pin the stable PATH location the service
  # unit execs. With apt/nodesource npm the global shim already IS
  # /usr/local/bin/t3; other prefixes get a symlink (never to itself).
  t3_bin="$(command -v t3 || true)"
  if [[ -z "${t3_bin}" ]]; then
    err "t3 install completed, but no t3 binary was found on PATH"
    return 1
  fi
  if [[ "${t3_bin}" != "/usr/local/bin/t3" ]]; then
    resolved="$(readlink -f "${t3_bin}" 2>/dev/null || echo "${t3_bin}")"
    if [[ "${resolved}" == "/usr/local/bin/t3" || ! -x "${resolved}" ]]; then
      err "refusing to create t3 symlink: resolved path is invalid (${resolved})"
      return 1
    fi
    ln -sf "${resolved}" /usr/local/bin/t3
  fi
  t3_bundle="$(readlink -f "$(command -v t3)" 2>/dev/null || command -v t3)"
  if [[ "${_t3_prebuilt}" == true ]]; then
    t3_bundle="$(dirname "$(dirname "${t3_bundle}")")/apps/server/dist/bin.mjs"
  fi

  local _t3_pub_before="" _t3_pub_after="" _t3_unit_env_changed=false
  if [[ "${AI_TOOLS_UPDATE_ONLY}" != "true" ]]; then
    # Persist the bind settings so the unit's EnvironmentFile always defines them
    # (an older config.env predating T3 Code has no T3CODE_* keys, and systemd
    # would otherwise exec `t3 serve --host --port` with empty expansions).
    bash "${REPO_DIR}/bin/config-set.sh" "${CONFIG_FILE}" T3CODE_HOST "${T3CODE_HOST}"
    bash "${REPO_DIR}/bin/config-set.sh" "${CONFIG_FILE}" T3CODE_PORT "${T3CODE_PORT}"
    bash "${REPO_DIR}/bin/config-set.sh" "${CONFIG_FILE}" T3CODE_CHANNEL "${T3CODE_CHANNEL}"
    bash "${REPO_DIR}/bin/config-set.sh" "${CONFIG_FILE}" CONSTRUCT_T3_VOICE_INPUT \
      "$([[ "${T3CODE_PATCHED:-false}" == "true" ]] && echo true || echo false)"

    # HTTPS reverse proxy for the web GUI. Runs BEFORE the service restart below so
    # config.env already holds T3CODE_PUBLIC_BASE_URL when `t3 serve` starts (the
    # patched server reads it once, at startup, for its pairing/startup URLs), and
    # deliberately BEFORE the unchanged-build early return so flipping the HTTPS
    # toggle is reconciled even when the T3 build itself is untouched. Best-effort:
    # the setup script degrades to plain HTTP on its own rather than failing the
    # T3 install, so a non-zero exit here is reported and then tolerated.
    _t3_pub_before="$(sed -n 's/^T3CODE_PUBLIC_BASE_URL=//p' "${CONFIG_FILE}" 2>/dev/null | head -1 || true)"
    # Added only when there is one (a service-managed VM behind a host forward), so the
    # default path's invocation stays argument-for-argument identical.
    local _t3_pub_env=()
    if [[ -n "${T3CODE_PUBLIC_PORT}" ]]; then _t3_pub_env=("T3CODE_PUBLIC_PORT=${T3CODE_PUBLIC_PORT}"); fi
    env T3CODE_HTTPS="${T3CODE_HTTPS}" T3CODE_HTTPS_PORT="${T3CODE_HTTPS_PORT}" \
      ${_t3_pub_env[@]+"${_t3_pub_env[@]}"} \
      T3CODE_PORT="${T3CODE_PORT}" CONSTRUCT_EXTERNAL_HOST="${CONSTRUCT_EXTERNAL_HOST}" \
      CONFIG_FILE="${CONFIG_FILE}" REPO_DIR="${REPO_DIR}" \
      bash "${REPO_DIR}/bin/setup-t3-https.sh" \
      || warn "WARNING: T3 Code HTTPS setup failed; the web GUI stays on plain HTTP (:${T3CODE_PORT})"
    _t3_pub_after="$(sed -n 's/^T3CODE_PUBLIC_BASE_URL=//p' "${CONFIG_FILE}" 2>/dev/null | head -1 || true)"

    # The unit is refreshed before the unchanged-build early return: a changed unit
    # setting (OOMPolicy, say) must reach a VM whose T3 build did not change, and
    # daemon-reload applies it to the running server without a restart. A changed
    # Environment= line cannot reach an already-running process via daemon-reload,
    # so track that separately and let the server restart once below.
    install -d -m 0755 "${WORKSPACE_ROOT}"
    local _t3_unit=/etc/systemd/system/t3code-serve.service _t3_unit_new
    _t3_unit_new="$(sed "s|^WorkingDirectory=.*|WorkingDirectory=${WORKSPACE_ROOT}|" "${REPO_DIR}/systemd/t3code-serve.service")"
    if [[ "$(cat "${_t3_unit}" 2>/dev/null)" != "${_t3_unit_new}" ]]; then
      if [[ "$(grep '^Environment=' "${_t3_unit}" 2>/dev/null || true)" != "$(grep '^Environment=' <<<"${_t3_unit_new}" || true)" ]]; then
        _t3_unit_env_changed=true
      fi
      printf '%s\n' "${_t3_unit_new}" >"${_t3_unit}"
      chmod 0644 "${_t3_unit}"
      systemctl daemon-reload
    fi

    # Tells the threads a reprovision or reinstall interrupted what happened, once the
    # run is done (docs/provisioning.md, "Resuming interrupted T3 Code threads").
    # Refreshed with the T3 unit, before the early return, for the same reason.
    install -m 0755 "${REPO_DIR}/bin/construct-t3-resume.py" /usr/local/bin/construct-t3-resume
    if ! cmp -s "${REPO_DIR}/systemd/construct-t3-resume.service" /etc/systemd/system/construct-t3-resume.service; then
      install -m 0644 "${REPO_DIR}/systemd/construct-t3-resume.service" /etc/systemd/system/construct-t3-resume.service
      systemctl daemon-reload
    fi
    systemctl enable --quiet construct-t3-resume.service

    install_t3_preview_browser_deps || warn "Could not install T3 preview browser libraries; continuing"

    migrate_t3_native_limit_resume
    configure_t3_providers || warn "Could not set T3 Code's providers; continuing"
  fi

  # On an unchanged upstream T3 + Construct revision, the source builder has
  # already restored the exact server symlink and Desktop status. If that same
  # build is active, avoid re-patching, rewriting the unit, restarting T3, and
  # re-registering every workspace repo during routine reprovisions.
  if [[ "${T3CODE_PATCHED:-false}" == "true" ]]; then
    _wanted_t3_build="$(sed -n 's/^T3CODE_BUILD_KEY=//p' /etc/construct/t3code-desktop-status 2>/dev/null | head -1)"
    _active_t3_build="$(cat /etc/construct/t3code-installed-build 2>/dev/null || true)"
    if t3_can_skip_restart "${_wanted_t3_build}" "${_active_t3_build}" "${_t3_pub_before}" "${_t3_pub_after}" && \
       [[ "${_t3_unit_env_changed:-false}" != "true" ]] && \
       systemctl is-active --quiet t3code-serve; then
      note "T3 Code build is unchanged and already running; skipping its reinstall/restart."
      prune_t3_installs || warn "Could not remove superseded T3 builds; continuing"
      return 0
    fi
    if [[ "${_t3_pub_before}" != "${_t3_pub_after}" ]]; then
      note "T3 Code's public base URL changed (${_t3_pub_before:-<none>} -> ${_t3_pub_after:-<none>}); restarting t3code-serve so the server picks it up."
    elif [[ "${_t3_unit_env_changed:-false}" == "true" ]]; then
      note "T3 Code's systemd environment changed; restarting t3code-serve so the server picks it up."
    fi
  elif [[ "${_t3_stock_unchanged}" == true ]]; then
    # The stock twin of the rule above: the same release is installed and running, and
    # the last run of THIS mode already reverted the runtime patches and wrote the unit.
    _active_t3_build="$(cat /etc/construct/t3code-installed-build 2>/dev/null || true)"
    if t3_can_skip_restart "${_t3_stock_key}" "${_active_t3_build}" "${_t3_pub_before}" "${_t3_pub_after}" && \
       [[ "${_t3_unit_env_changed:-false}" != "true" ]] && \
       systemctl is-active --quiet t3code-serve; then
      note "T3 Code ${_wanted_ver} (stock) is unchanged and already running; skipping its reinstall/restart."
      prune_t3_installs || warn "Could not remove superseded T3 builds; continuing"
      return 0
    fi
    if [[ "${_t3_pub_before}" != "${_t3_pub_after}" ]]; then
      note "T3 Code's public base URL changed (${_t3_pub_before:-<none>} -> ${_t3_pub_after:-<none>}); restarting t3code-serve so the server picks it up."
    elif [[ "${_t3_unit_env_changed:-false}" == "true" ]]; then
      note "T3 Code's systemd environment changed; restarting t3code-serve so the server picks it up."
    fi
  fi

  # Source and prebuilt builds already contain their runtime patches. Stock
  # mode installs a pristine npm package before reaching this point. The unit
  # itself was written above.
  systemctl daemon-reload
  systemctl enable t3code-serve
  systemctl restart t3code-serve

  if [[ "${AI_TOOLS_UPDATE_ONLY}" != "true" ]]; then
    register_t3_projects
  fi

  if systemctl is-active --quiet t3code-serve; then
    if [[ "${T3CODE_PATCHED:-false}" == "true" ]]; then
      sed -n 's/^T3CODE_BUILD_KEY=//p' /etc/construct/t3code-desktop-status | head -1 > /etc/construct/t3code-installed-build
    elif [[ -n "${_t3_stock_key}" && "${_t3_stock_failed:-false}" != "true" ]]; then
      # Only once the stock install succeeded and the server is up: a failed run must not let the next one skip.
      printf '%s\n' "${_t3_stock_key}" > /etc/construct/t3code-installed-build
    fi
    echo "t3code-serve is running on ${T3CODE_HOST}:${T3CODE_PORT}"
    prune_t3_installs || warn "Could not remove superseded T3 builds; continuing"
    # Only claim HTTPS when the proxy actually came up (the setup script writes
    # this file last, and removes it whenever it had to fall back to plain HTTP).
    if [[ -s /etc/construct/t3code-https-status ]]; then
      echo "t3code HTTPS: $(sed -n 's/^T3CODE_PUBLIC_BASE_URL=//p' /etc/construct/t3code-https-status | head -1)"
    fi
  else
    warn "WARNING: t3code-serve failed to start; recent status and logs:"
    systemctl --no-pager --full status t3code-serve >&2 || true
    journalctl -u t3code-serve --no-pager -n 30 >&2 || true
  fi
}

# Sourced for the helpers only (unit tests): stop before anything installs.
if [[ "${_FUNCS_ONLY}" == "true" ]]; then
  return 0 2>/dev/null || exit 0
fi

failed=0
run_tool() {
  local title="$1" fn="$2" rc
  # The parent temporarily disables errexit only around the subshell status
  # collection. The subshell re-enables it so a bare failure inside one installer
  # stops that tool without stopping the later independent tools.
  set +e
  ( set -e; "${fn}" )
  rc=$?
  set -e
  if [[ "${rc}" -ne 0 ]]; then
    warn "${title} failed (exit ${rc}); continuing with the remaining AI tools"
    failed=$((failed + 1))
  fi
}

if has_tool opencode; then
  run_tool "opencode installation" install_opencode
fi

if has_tool claude-code; then
  run_tool "Claude Code installation" install_claude_code
fi

if has_tool codex; then
  run_tool "Codex installation" install_codex
fi

if has_tool antigravity; then
  run_tool "Antigravity installation" install_antigravity
fi

if has_tool t3code; then
  run_tool "T3 Code installation" install_t3code
fi

if has_tool pi; then
  warn "pi selected, but no installer is implemented yet. Selection is recorded in ${CONFIG_FILE}."
fi

configure_console_info() {
  install -m 0755 "${REPO_DIR}/bin/print-connection-info.sh" /usr/local/bin/construct-print-connection-info
  install -m 0644 "${REPO_DIR}/systemd/construct-console-info.service" /etc/systemd/system/construct-console-info.service
  systemctl daemon-reload
  systemctl enable construct-console-info
  "${REPO_DIR}/bin/update-login-banner.sh"
  "${REPO_DIR}/bin/print-connection-info.sh"
}
if [[ "${AI_CONSOLE_INTEGRATION}" == "true" ]]; then
  run_tool "AI tool console integration" configure_console_info
fi

if [[ "${failed}" -gt 0 ]]; then
  err "${failed} AI tool area(s) failed"
  exit 1
fi
