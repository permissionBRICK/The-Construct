#!/usr/bin/env bash
# Plain-Bash regression tests for T3's server-side preview browser setup on root
# Construct VMs. Run:
#   bash test/t3-preview-browser.test.sh

set -u

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SCRIPT="${ROOT}/bin/install-ai-tools.sh"
LINE='Environment=T3CODE_SERVER_BROWSER_SANDBOX=0'
tmp="$(mktemp -d)"
trap 'rm -rf "${tmp}"' EXIT

pass=0
fail=0
check() {
  local name="$1"
  shift
  if "$@"; then
    pass=$((pass + 1))
    printf '  PASS  %s\n' "${name}"
  else
    fail=$((fail + 1))
    printf '  FAIL  %s\n' "${name}"
  fi
}

# ── systemd units ────────────────────────────────────────────────────────────

check "systemd/t3code-serve.service sets T3CODE_SERVER_BROWSER_SANDBOX=0" \
  grep -qx "${LINE}" "${ROOT}/systemd/t3code-serve.service"
check "Companion's embedded T3 unit sets T3CODE_SERVER_BROWSER_SANDBOX=0" \
  grep -qx "${LINE}" "${ROOT}/agent/src/Construct.Companion.Core/State/T3Code.cs"

# ── install_t3_preview_browser_deps ──────────────────────────────────────────

run_deps() {
  local mode="$1" log="$2"
  CONSTRUCT_AI_TOOLS_FUNCS_ONLY=true MODE="${mode}" LOG="${log}" \
    bash -c '
      source "$1" >/dev/null 2>&1
      step() { :; }
      dpkg-query() {
        local pkg="${@: -1}"
        case "${MODE}" in
          all-installed)
            echo "install ok installed"
            return 0
            ;;
          missing-t64|missing-legacy)
            case "${pkg}" in
              libnss3|libglib2.0-0t64|libglib2.0-0|libasound2t64|libasound2|fonts-liberation)
                return 1
                ;;
              *)
                echo "install ok installed"
                return 0
                ;;
            esac
            ;;
        esac
      }
      apt-cache() {
        local pkg="$2"
        case "${MODE}" in
          missing-t64)
            return 0
            ;;
          missing-legacy)
            [[ "${pkg}" == *t64 ]] && return 1
            return 0
            ;;
        esac
      }
      apt_get() {
        printf "%s\n" "$*" >>"${LOG}"
      }
      install_t3_preview_browser_deps
    ' _ "${SCRIPT}"
}

log_all="${tmp}/apt-all.log"
: >"${log_all}"
run_deps all-installed "${log_all}"
check "deps: skips apt when every required library and font is installed" \
  test ! -s "${log_all}"

log_t64="${tmp}/apt-t64.log"
: >"${log_t64}"
run_deps missing-t64 "${log_t64}"
check "deps: runs apt_get update when packages are missing" \
  grep -qx 'update' "${log_t64}"
check "deps: installs missing t64 packages with --no-install-recommends" \
  grep -qx 'install -y --no-install-recommends libnss3 libglib2.0-0t64 libasound2t64 fonts-liberation' "${log_t64}"

log_legacy="${tmp}/apt-legacy.log"
: >"${log_legacy}"
run_deps missing-legacy "${log_legacy}"
check "deps: falls back to non-t64 package names when t64 is unavailable" \
  grep -qx 'install -y --no-install-recommends libnss3 libglib2.0-0 libasound2 fonts-liberation' "${log_legacy}"

# ── install_t3code wiring & unit Environment= restart trigger ────────────────

installer="$(cat "${SCRIPT}")"
deps_at="$(grep -n 'install_t3_preview_browser_deps || warn' "${SCRIPT}" | head -1 | cut -d: -f1)"
skip_at="$(grep -n 'skipping its reinstall/restart' "${SCRIPT}" | head -1 | cut -d: -f1)"
check "installer: provisions preview browser deps before the unchanged-build early return" \
  test -n "${deps_at}" -a -n "${skip_at}" -a "${deps_at:-0}" -lt "${skip_at:-0}"

unit_snippet="$(sed -n '/^    local _t3_unit=\/etc\/systemd\/system\/t3code-serve.service/,/^    fi$/p' "${SCRIPT}")"
run_unit_refresh() {
  local old_unit="$1"
  local fake_unit="${tmp}/t3code-serve.service"
  printf '%s\n' "${old_unit}" >"${fake_unit}"
  bash -c '
    REPO_DIR="$1"
    WORKSPACE_ROOT="/root/repos"
    _t3_unit_env_changed=false
    systemctl() { :; }
    run_snippet() {
      eval "${1//\/etc\/systemd\/system\/t3code-serve.service/${2}}"
    }
    run_snippet "$2" "$3"
    printf "%s\n" "${_t3_unit_env_changed}"
  ' _ "${ROOT}" "${unit_snippet}" "${fake_unit}"
}

old_without_sandbox="$(grep -v '^Environment=T3CODE_SERVER_BROWSER_SANDBOX=' "${ROOT}/systemd/t3code-serve.service")"
check "installer: adding an Environment= line flags _t3_unit_env_changed=true" \
  test "$(run_unit_refresh "${old_without_sandbox}")" = "true"

old_oom_only="$(sed 's/^OOMPolicy=continue$/OOMPolicy=stop/' "${ROOT}/systemd/t3code-serve.service")"
check "installer: non-Environment= unit changes keep _t3_unit_env_changed=false" \
  test "$(run_unit_refresh "${old_oom_only}")" = "false"

check "installer: unchanged-build fast paths check _t3_unit_env_changed before skipping restart" \
  test "$(grep -Fc "[[ \"\${_t3_unit_env_changed:-false}\" != \"true\" ]]" <<<"${installer}")" -eq 2

printf '\n%d passed, %d failed\n' "${pass}" "${fail}"
(( fail == 0 ))
