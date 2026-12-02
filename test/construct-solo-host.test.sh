#!/usr/bin/env bash
# Regression tests for bin/construct-solo-host.sh: a Solo guest's *.mshome.net service name
# pinned to the Default Switch gateway when Windows' DNS answers with an address the VM
# cannot reach (WSL2's), and nothing else in /etc/hosts touched.
# Run: bash test/construct-solo-host.test.sh
set -uo pipefail
repo="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck disable=SC1091
. "${repo}/test/helpers/isolate-env.sh"
script="${repo}/bin/construct-solo-host.sh"
work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT

pass=0
fail=0
ok() {
  local name="$1"
  shift
  if "$@"; then pass=$((pass + 1)); printf '  PASS  %s\n' "${name}"; else fail=$((fail + 1)); printf '  FAIL  %s\n' "${name}"; fi
}

# Stubs: the default route, the resolver and the TCP probe, each driven by a file.
mkdir -p "${work}/bin"
cat >"${work}/bin/ip" <<'STUB'
#!/usr/bin/env bash
[[ "$*" == "-4 route show default" ]] || exit 1
[[ -s "${SOLO_TEST}/gw" ]] && printf 'default via %s dev eth0 proto dhcp src 192.0.2.50 metric 100\n' "$(cat "${SOLO_TEST}/gw")"
exit 0
STUB
cat >"${work}/bin/getent" <<'STUB'
#!/usr/bin/env bash
[[ "$1" == ahostsv4 ]] || exit 1
# What the resolver answers: our own pin in the hosts file wins, as with nsswitch "files dns".
pin="$(awk -v h="$2" '$2 == h { print $1; exit }' "${CONSTRUCT_HOSTS_FILE}")"
ip="${pin:-$(cat "${SOLO_TEST}/dns" 2>/dev/null)}"
[[ -n "${ip}" ]] || exit 2
printf '%s STREAM %s\n%s DGRAM\n' "${ip}" "$2" "${ip}"
STUB
cat >"${work}/probe" <<'STUB'
#!/usr/bin/env bash
printf '%s:%s\n' "$1" "$2" >>"${SOLO_TEST}/probes"
grep -qxF "$1:$2" "${SOLO_TEST}/answers" 2>/dev/null
STUB
chmod +x "${work}/bin/ip" "${work}/bin/getent" "${work}/probe"

export SOLO_TEST="${work}" CONSTRUCT_HOSTS_FILE="${work}/hosts" CONSTRUCT_SOLO_PROBE="${work}/probe" CONFIG_FILE="${work}/config.env"
export PATH="${work}/bin:${PATH}"
URL='https://pc.mshome.net:7462'
base=$'127.0.0.1 localhost\n127.0.1.1 work-vm\n# a comment the admin keeps\n198.51.100.9 other.example'

reset() {
  printf '%s\n' "${base}" >"${work}/hosts"
  chmod 0644 "${work}/hosts"
  rm -f "${work}/probes" "${work}/answers" "${work}/dns" "${work}/gw"
  [[ -z "${1:-}" ]] || printf '%s\n' "$1" >"${work}/gw"
  [[ -z "${2:-}" ]] || printf '%s\n' "$2" >"${work}/dns"
  shift 2 2>/dev/null || true
  local a
  for a in "$@"; do printf '%s\n' "${a}" >>"${work}/answers"; done
}
run() { CONSTRUCT_SERVICE_URL="${1-${URL}}" bash "${script}" 2>"${work}/err"; }
pinned() { grep -c '# construct-solo-host$' "${work}/hosts"; }
others_kept() { [[ "$(grep -v '# construct-solo-host' "${work}/hosts")" == "${base}" ]]; }

ok "script parses" bash -n "${script}"

# DNS answers with WSL's address, which does not answer; the gateway does.
reset 192.0.2.1 203.0.113.20 192.0.2.1:7462
run
ok "WSL answer: exits 0" test $? = 0
ok "WSL answer: pinned to the gateway" grep -qx '192.0.2.1 pc.mshome.net # construct-solo-host' "${work}/hosts"
ok "WSL answer: every other line kept, in order" others_kept
ok "WSL answer: mode stays 0644" test "$(stat -c %a "${work}/hosts")" = 644
ok "WSL answer: the resolved address was probed on the service port first" test "$(head -n 1 "${work}/probes")" = 203.0.113.20:7462
ok "WSL answer: no temporary file left" test -z "$(find "${work}" -maxdepth 1 -name '.hosts.construct.*')"

# Again: the name now resolves to the gateway (the pin); nothing changes.
cp "${work}/hosts" "${work}/hosts.before"
run
ok "second run: unchanged" cmp -s "${work}/hosts.before" "${work}/hosts"
ok "second run: one pin only" test "$(pinned)" = 1

# Windows restarted: a new gateway, the old pin's address no longer answers.
printf '192.0.2.129\n' >"${work}/gw"
printf '192.0.2.129:7462\n' >"${work}/answers"
run
ok "new gateway: the pin follows it" grep -qx '192.0.2.129 pc.mshome.net # construct-solo-host' "${work}/hosts"
ok "new gateway: still one pin" test "$(pinned)" = 1
ok "new gateway: other lines kept" others_kept

# The DNS answer works (no WSL on the PC): nothing pinned.
reset 192.0.2.1 192.0.2.77 192.0.2.77:7462
run
ok "working DNS: no pin" test "$(pinned)" = 0

# DNS answers with the gateway itself: no pin, no probe needed.
reset 192.0.2.1 192.0.2.1
run
ok "DNS = gateway: no pin" test "$(pinned)" = 0
ok "DNS = gateway: nothing probed" test ! -e "${work}/probes"

# Neither answers: nothing changes (no guess).
reset 192.0.2.1 203.0.113.20
run
ok "nothing answers: exits 0" test $? = 0
ok "nothing answers: no pin" test "$(pinned)" = 0

# Unresolvable name, the gateway answers: pinned.
reset 192.0.2.1 '' 192.0.2.1:7462
run
ok "unresolvable: pinned to the gateway" test "$(pinned)" = 1

# No default gateway: a safe no-op.
reset '' 203.0.113.20
run
ok "no gateway: exits 0" test $? = 0
ok "no gateway: hosts unchanged" others_kept

# Not an mshome.net host: never pins, and removes a pin left earlier.
reset 192.0.2.1 203.0.113.20 192.0.2.1:443 192.0.2.1:7462
run 'https://engine.example:7462'
ok "other host: no pin" test "$(pinned)" = 0
ok "other host: nothing probed" test ! -e "${work}/probes"
printf '192.0.2.1 pc.mshome.net # construct-solo-host\n' >>"${work}/hosts"
chmod 0644 "${work}/hosts"
run 'https://engine.example:7462'
ok "other host: the old pin is removed" test "$(pinned)" = 0
ok "other host: every other line kept" others_kept
ok "other host: mode stays 0644" test "$(stat -c %a "${work}/hosts")" = 644
printf '192.0.2.1 pc.mshome.net # construct-solo-host\n' >>"${work}/hosts"
run ''
ok "no service URL: the old pin is removed too" test "$(pinned)" = 0

# The URL from config.env, and the default port 443.
reset 192.0.2.1 203.0.113.20 192.0.2.1:443
printf "CONSTRUCT_SERVICE_URL='https://PC.mshome.net'\n" >"${CONFIG_FILE}"
CONSTRUCT_SERVICE_URL='' bash "${script}" 2>/dev/null
ok "config.env URL, port 443: pinned (lower case)" grep -qx '192.0.2.1 pc.mshome.net # construct-solo-host' "${work}/hosts"
rm -f "${CONFIG_FILE}"

# provision.sh's step: installs the script, the boot unit and the networkd-dispatcher hook,
# enables the unit and runs the check once (extracted the way test/idle-report.test.sh does).
prov="${work}/prov"
mkdir -p "${prov}/bin" "${prov}/units" "${prov}/networkd-dispatcher"
cat >"${prov}/systemctl" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"${SOLO_TEST}/systemctl.calls"
STUB
chmod +x "${prov}/systemctl"
eval "$(sed -n '/^setup_solo_host() {/,/^}/p' "${repo}/bin/provision.sh")"
reset 192.0.2.1 203.0.113.20 192.0.2.1:7462
REPO_DIR="${repo}" CONSTRUCT_SERVICE_URL="${URL}" CONSTRUCT_BIN_DIR="${prov}/bin" CONSTRUCT_SYSTEMD_DIR="${prov}/units" \
  CONSTRUCT_NETWORKD_DISPATCHER_DIR="${prov}/networkd-dispatcher/routable.d" CONSTRUCT_SYSTEMCTL="${prov}/systemctl" \
  setup_solo_host 2>/dev/null
ok "provision: the step succeeds" test $? = 0
ok "provision: script installed 0755" test "$(stat -c %a "${prov}/bin/construct-solo-host.sh")" = 755
ok "provision: unit installed" cmp -s "${repo}/systemd/construct-solo-host.service" "${prov}/units/construct-solo-host.service"
ok "provision: dispatcher hook installed 0755" test "$(stat -c %a "${prov}/networkd-dispatcher/routable.d/50-construct-solo-host")" = 755
ok "provision: unit enabled" grep -qx 'enable construct-solo-host.service' "${work}/systemctl.calls"
ok "provision: the check ran (pinned)" test "$(pinned)" = 1

# Only a *.mshome.net URL installs the check; any other URL (or none) retires it.
eval "$(grep -m1 '^solo_url_re=' "${repo}/bin/provision.sh")"
# shellcheck disable=SC2154 # set by the eval above
solo_url() { [[ "$1" =~ ${solo_url_re} ]]; }
ok "provision gate: an mshome.net URL installs the check" solo_url 'https://pc.mshome.net:7462'
not_solo_url() { ! solo_url "$1"; }
ok "provision gate: another engine does not" not_solo_url 'https://engine.example:7462'
ok "provision gate: a look-alike name does not" not_solo_url 'https://pc.mshome.net.example:7462'
ok "provision gate: no URL does not" not_solo_url ''
eval "$(sed -n '/^retire_solo_host() {/,/^}/p' "${repo}/bin/provision.sh")"
reset 192.0.2.1 203.0.113.20 192.0.2.1:7462
printf '192.0.2.1 pc.mshome.net # construct-solo-host\n' >>"${work}/hosts"
: >"${work}/systemctl.calls"
REPO_DIR="${repo}" CONSTRUCT_SERVICE_URL='https://engine.example:7462' CONSTRUCT_SYSTEMD_DIR="${prov}/units" \
  CONSTRUCT_NETWORKD_DISPATCHER_DIR="${prov}/networkd-dispatcher/routable.d" CONSTRUCT_SYSTEMCTL="${prov}/systemctl" \
  retire_solo_host 2>/dev/null
ok "retire: the step succeeds" test $? = 0
ok "retire: unit disabled, never enabled" sh -c "grep -qx 'disable construct-solo-host.service' '${work}/systemctl.calls' && ! grep -q '^enable' '${work}/systemctl.calls'"
ok "retire: unit removed" test ! -e "${prov}/units/construct-solo-host.service"
ok "retire: dispatcher hook removed" test ! -e "${prov}/networkd-dispatcher/routable.d/50-construct-solo-host"
ok "retire: the stale pin is removed" test "$(pinned)" = 0
ok "retire: other hosts lines kept" others_kept
: >"${work}/systemctl.calls"
REPO_DIR="${repo}" CONSTRUCT_SERVICE_URL='' CONSTRUCT_SYSTEMD_DIR="${prov}/units" \
  CONSTRUCT_NETWORKD_DISPATCHER_DIR="${prov}/networkd-dispatcher/routable.d" CONSTRUCT_SYSTEMCTL="${prov}/systemctl" \
  retire_solo_host 2>/dev/null
ok "retire without a URL or anything installed: succeeds" test $? = 0
ok "retire without anything installed: no systemctl" test ! -s "${work}/systemctl.calls"
ok "the unit runs the installed script" grep -qx 'ExecStart=/usr/local/bin/construct-solo-host.sh' "${repo}/systemd/construct-solo-host.service"
ok "the dispatcher hook parses" sh -n "${repo}/systemd/networkd-dispatcher/50-construct-solo-host"

printf '\n%s passed, %s failed\n' "${pass}" "${fail}"
[[ "${fail}" -eq 0 ]]
