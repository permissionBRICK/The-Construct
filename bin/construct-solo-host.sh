#!/usr/bin/env bash
# Keep a Solo (Hyper-V Default Switch) guest able to reach its host's engine by name.
#
# On a Windows PC with WSL2, Windows' ICS DNS answers <host>.mshome.net inside Default
# Switch VMs with the WSL adapter's address, which the VM cannot reach. The VM's IPv4
# default gateway is always the host's current Default Switch address (it changes when
# Windows restarts). For a *.mshome.net CONSTRUCT_SERVICE_URL this script checks the
# name: when it resolves to an address that does not answer while the gateway answers
# on the service port, it pins "<gateway> <host> # construct-solo-host" in /etc/hosts
# (replacing an earlier pin, keeping every other line and the file's mode). With any
# other service URL it removes a pin it left earlier. No gateway, nothing reachable,
# or a name that already works: nothing changes. Runs at provision, at boot and when
# a link becomes routable (networkd-dispatcher).
#
# Overrides (tests): CONFIG_FILE, CONSTRUCT_SERVICE_URL, CONSTRUCT_HOSTS_FILE,
# CONSTRUCT_SOLO_PROBE (a command "<probe> <ip> <port>" that succeeds when the port
# answers), CONSTRUCT_SOLO_TIMEOUT (seconds, default 2). `ip` and `getent` come from PATH.
set -uo pipefail

CONFIG_FILE="${CONFIG_FILE:-/etc/construct/config.env}"
HOSTS_FILE="${CONSTRUCT_HOSTS_FILE:-/etc/hosts}"
TIMEOUT="${CONSTRUCT_SOLO_TIMEOUT:-2}"
MARK='# construct-solo-host'

log() { printf 'construct-solo-host: %s\n' "$*" >&2; }

# A value from config.env (shell-quoted, as provision.sh writes it).
cfg() {
  [[ -r "${CONFIG_FILE}" ]] || return 0
  python3 - "${CONFIG_FILE}" "$1" <<'PY'
import pathlib, shlex, sys
for line in pathlib.Path(sys.argv[1]).read_text().splitlines():
    if line.startswith(sys.argv[2] + '='):
        try:
            parts = shlex.split(line.split('=', 1)[1])
        except ValueError:
            parts = []
        print(parts[0] if len(parts) == 1 else '')
        break
PY
}

gateway() { ip -4 route show default 2>/dev/null | awk '{ for (i = 1; i < NF; i++) if ($i == "via") { print $(i + 1); exit } }'; }

resolve() { getent ahostsv4 "$1" 2>/dev/null | awk 'NR == 1 { print $1 }'; }

probe() {
  if [[ -n "${CONSTRUCT_SOLO_PROBE:-}" ]]; then
    "${CONSTRUCT_SOLO_PROBE}" "$1" "$2"
  else
    # shellcheck disable=SC2016 # expanded by the inner bash, from its own arguments
    timeout "${TIMEOUT}" bash -c ': <"/dev/tcp/$1/$2"' _ "$1" "$2" 2>/dev/null
  fi
}

# Rewrites the hosts file without our pin, plus the new pin line when given. Atomic:
# a temporary file next to it, the original's mode (0644 when it had none), then rename.
write_hosts() {
  local line="${1:-}" dir tmp mode
  dir="$(dirname -- "${HOSTS_FILE}")"
  tmp="$(mktemp "${dir}/.hosts.construct.XXXXXX")" || return 1
  mode="$(stat -c %a -- "${HOSTS_FILE}" 2>/dev/null)" || mode=644
  {
    [[ -f "${HOSTS_FILE}" ]] && grep -vF -- "${MARK}" "${HOSTS_FILE}"
    [[ -z "${line}" ]] || printf '%s\n' "${line}"
  } >"${tmp}"
  if ! chmod "${mode}" "${tmp}" || ! mv -f -- "${tmp}" "${HOSTS_FILE}"; then
    rm -f -- "${tmp}"
    return 1
  fi
}

unpin() {
  [[ -f "${HOSTS_FILE}" ]] && grep -qF -- "${MARK}" "${HOSTS_FILE}" || return 0
  write_hosts "" && log "removed the ${HOSTS_FILE} pin"
}

url="${CONSTRUCT_SERVICE_URL:-$(cfg CONSTRUCT_SERVICE_URL)}"
if [[ ! "${url}" =~ ^https://([A-Za-z0-9-]+\.mshome\.net)(:([0-9]{1,5}))?(/.*)?$ ]]; then
  unpin
  exit $?
fi
host="${BASH_REMATCH[1],,}"
port="${BASH_REMATCH[3]:-443}"

gw="$(gateway)"
if [[ ! "${gw}" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]]; then
  log "no IPv4 default gateway; ${host} left as it resolves"
  exit 0
fi

resolved="$(resolve "${host}")"
[[ "${resolved}" == "${gw}" ]] && exit 0
if [[ -n "${resolved}" ]] && probe "${resolved}" "${port}"; then
  exit 0
fi
if ! probe "${gw}" "${port}"; then
  log "${host} (${resolved:-unresolved}) and the gateway ${gw} both do not answer on ${port}; nothing changed"
  exit 0
fi
write_hosts "${gw} ${host} ${MARK}" || { log "could not update ${HOSTS_FILE}"; exit 1; }
log "${host} resolved to ${resolved:-nothing}, which does not answer; pinned to the gateway ${gw}"
