#!/usr/bin/env python3
"""Enroll an existing Construct guest, without running provisioning or restarting apps.

The elevated coordinator sends JSON on stdin over the existing, host-key-verified SSH
connection. Secrets never appear in process arguments or console output.
"""
import errno
import json
import os
from pathlib import Path
import re
import shlex
import socket
import ssl
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request


class EnrollmentError(ValueError):
    """A fixed, credential-free diagnostic safe to show in the setup console."""


def failure_message(error):
    # Never stringify arbitrary exceptions: URLs, HTTP bodies and subprocess
    # arguments can contain credentials. Report known categories and numeric codes.
    if isinstance(error, EnrollmentError):
        return str(error)
    if isinstance(error, UnicodeError):
        return "Enrollment input is not UTF-8. Update the Windows Construct client and retry."
    if isinstance(error, json.JSONDecodeError):
        return "Enrollment input is not valid JSON. Update the Windows Construct client and retry."
    if isinstance(error, urllib.error.HTTPError):
        return "Host identity API returned HTTP %d; verify host authentication and service logs." % error.code
    if isinstance(error, urllib.error.URLError):
        return failure_message(error.reason) if isinstance(error.reason, Exception) else "Guest could not connect to the host API."
    if isinstance(error, ssl.SSLCertVerificationError):
        return "Host TLS certificate verification failed (code %s); check its hostname and validity." % getattr(error, "verify_code", "unknown")
    if isinstance(error, ssl.SSLError):
        return "TLS negotiation with the host API failed."
    if isinstance(error, socket.gaierror):
        return "The guest cannot resolve the host address. Check guest DNS or use a reachable host address."
    if isinstance(error, TimeoutError):
        return "The guest connection to the host API timed out. Check routing and the host firewall on TCP 7462."
    if isinstance(error, ConnectionRefusedError):
        return "The host refused the guest connection on TCP 7462. Check that constructd is listening."
    if isinstance(error, subprocess.CalledProcessError):
        return "Guest heartbeat setup failed (systemctl exit %d). Check the guest systemd logs." % error.returncode
    if isinstance(error, OSError):
        return "Guest enrollment encountered an OS error (%s)." % errno.errorcode.get(error.errno, "unknown")
    return "Guest enrollment failed (%s)." % type(error).__name__


def update_config(text, values):
    lines = [line for line in text.splitlines() if line.partition("=")[0] not in values]
    return "\n".join(lines + [key + "=" + shlex.quote(str(value)) for key, value in values.items()]) + "\n"


def atomic_write(path, data, mode):
    fd, temporary = tempfile.mkstemp(prefix=".adopt-", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as out:
            os.fchmod(out.fileno(), mode)
            out.write(data)
            out.flush()
            os.fsync(out.fileno())
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


SOLO_MARK = "# construct-solo-host"
SOLO_HELPER = "construct-solo-host.sh"


def default_gateway(run=subprocess.run):
    # The VM's IPv4 default route: on the Hyper-V Default Switch, the host PC's current address.
    try:
        out = run(["ip", "-4", "route", "show", "default"], capture_output=True, text=True, check=False).stdout
    except OSError:
        return None
    for line in out.splitlines():
        words = line.split()
        if "via" in words[:-1]:
            address = words[words.index("via") + 1]
            if re.fullmatch(r"\d{1,3}(?:\.\d{1,3}){3}", address):
                return address
    return None


def resolve_ipv4(host):
    try:
        return socket.getaddrinfo(host, None, socket.AF_INET, socket.SOCK_STREAM)[0][4][0]
    except (OSError, IndexError):
        return None


def answers(address, port, timeout=2):
    try:
        with socket.create_connection((address, port), timeout=timeout):
            return True
    except OSError:
        return False


def solo_host(url):
    """(host, port) for a Solo engine's *.mshome.net service URL, else None."""
    match = re.fullmatch(r"https://([A-Za-z0-9-]+\.mshome\.net):(\d{1,5})", url, re.IGNORECASE)
    return (match.group(1).lower(), int(match.group(2))) if match else None


def pin_solo_host(url, root=Path("/"), gateway=default_gateway, resolve=resolve_ipv4, probe=answers):
    """The check bin/construct-solo-host.sh makes at boot, before the guest first contacts a *.mshome.net host.

    With WSL2 on the PC, Windows' DNS answers <host>.mshome.net with the WSL address, which the VM cannot reach;
    the default gateway is the host. When the resolved address does not answer and the gateway does, the name is
    pinned to the gateway in /etc/hosts (other lines and the file's mode kept). Returns the pinned address or None.
    With any other URL a pin left earlier is removed.
    """
    hosts = root / "etc/hosts"
    match = solo_host(url)
    if not match:
        # Another engine (or none): a pin left by an earlier Solo adoption would misroute the name; remove it.
        if hosts.exists() and SOLO_MARK in hosts.read_text():
            text, mode = hosts.read_text(), hosts.stat().st_mode & 0o777
            atomic_write(hosts, "".join(line + "\n" for line in text.splitlines() if SOLO_MARK not in line).encode(), mode)
        return None
    host, port = match
    gw = gateway()
    if not gw:
        return None
    resolved = resolve(host)
    if resolved == gw or (resolved and probe(resolved, port)) or not probe(gw, port):
        return None
    text, mode = (hosts.read_text(), hosts.stat().st_mode & 0o777) if hosts.exists() else ("", 0o644)
    lines = [line for line in text.splitlines() if SOLO_MARK not in line]
    lines.append("%s %s %s" % (gw, host, SOLO_MARK))
    atomic_write(hosts, ("\n".join(lines) + "\n").encode(), mode)
    return gw


def verify_host(payload):
    context = ssl.create_default_context(cadata=payload["certificate"])
    request = urllib.request.Request(payload["serviceUrl"] + "/api/v1/vms/" + payload["name"] + "/identity",
                                     headers={"Authorization": "VmToken " + payload["vmToken"]})
    with urllib.request.urlopen(request, context=context, timeout=20) as response:
        try:
            identity = json.load(response)
        except (json.JSONDecodeError, UnicodeError):
            raise EnrollmentError("Host identity API returned invalid JSON.") from None
    if identity.get("vmName") != payload["name"] or identity.get("owner", "").lower() != payload["owner"].lower():
        raise EnrollmentError("host returned a different VM identity")


def enroll(payload, root=Path("/"), verify=None, run=subprocess.run, solo=pin_solo_host, say=lambda line: None):
    name = payload["name"]
    if not re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", name):
        raise EnrollmentError("invalid instance name")
    if (root / "etc/machine-id").read_text().strip() != payload["machineId"]:
        raise EnrollmentError("guest identity changed; conversion stopped")
    url = payload["serviceUrl"]
    if not re.fullmatch(r"https://[A-Za-z0-9.-]+:7462", url):
        raise EnrollmentError("invalid service URL")
    # Everything below may change /etc/hosts (the Solo pin, or removing a stale one) before the host is verified: a
    # failed adoption puts the file back exactly as it was, whichever step failed.
    hosts = root / "etc/hosts"
    snapshot = (hosts.read_bytes(), hosts.stat().st_mode & 0o777) if hosts.exists() else None
    try:
        install(payload, root, verify, run, solo, say, name, url)
    except BaseException:
        restore_hosts(hosts, snapshot)
        raise


def restore_hosts(hosts, snapshot):
    try:
        if snapshot is None:
            hosts.unlink(missing_ok=True)
        elif not hosts.exists() or hosts.read_bytes() != snapshot[0] or hosts.stat().st_mode & 0o777 != snapshot[1]:
            atomic_write(hosts, *snapshot)
    except OSError:
        pass


def install(payload, root, verify, run, solo, say, name, url):
    pinned = solo(url, root)
    if pinned:
        say("The host's name answered with an unreachable address; pinned it to the gateway %s." % pinned)
    if verify is None:
        verify_host(payload)
    else:
        verify(payload)
    config = root / "etc/construct/config.env"
    original = config.read_bytes()
    values = {"CONSTRUCT_SERVICE_URL": url, "CONSTRUCT_SERVICE_AUTH_SCHEME": "VmToken", "CONSTRUCT_SERVICE_CA_FILE": "/etc/construct/service-ca.pem",
              "CONSTRUCT_INSTANCE_NAME": name, "CONSTRUCT_EXTERNAL_HOST": payload["publicHost"],
              "CONSTRUCT_EXTERNAL_SSH_PORT": payload["sshPort"]}
    backups = {}
    changes = {
        config.parent / "service-ca.pem": (payload["certificate"].encode(), 0o644),
        config.parent / "vm-token": (payload["vmToken"].encode(), 0o600),
        config: (update_config(original.decode(), values).encode(), 0o600),
    }
    for filename, contents in payload.get("files", {}).items():
        if filename not in ("construct", "construct-vm.sh", "construct-expose.sh", "construct-secret.sh", "construct-config.sh", "construct-idle-report.sh", "construct-backup.sh",
                            SOLO_HELPER):
            raise EnrollmentError("unexpected guest helper")
        changes[root / "usr/local/bin" / filename] = (contents.encode(), 0o755)
    units = root / "etc/systemd/system"
    changes[units / "construct-idle-report.service"] = (b"[Unit]\nDescription=Construct activity heartbeat\nAfter=network-online.target\n[Service]\nType=oneshot\nUser=root\nExecStart=/usr/local/bin/construct-idle-report.sh\n", 0o644)
    changes[units / "construct-idle-report.timer"] = (b"[Unit]\nDescription=Construct activity heartbeat timer\n[Timer]\nOnBootSec=60\nOnUnitActiveSec=60\n[Install]\nWantedBy=timers.target\n", 0o644)
    # The Solo host check again at boot and whenever a link comes up: the gateway changes when Windows restarts.
    solo_unit = SOLO_HELPER in payload.get("files", {}) and solo_host(url) is not None
    solo_service_path = units / "construct-solo-host.service"
    solo_hook_path = root / "etc/networkd-dispatcher/routable.d/50-construct-solo-host"
    removals = []
    if solo_unit:
        changes[solo_service_path] = (b"[Unit]\nDescription=Pin the Solo host's engine name to the Default Switch gateway when DNS points elsewhere\n"
                                      b"Wants=network-online.target\nAfter=network-online.target\n[Service]\nType=oneshot\n"
                                      b"ExecStart=/usr/local/bin/construct-solo-host.sh\nTimeoutStartSec=30\n[Install]\nWantedBy=multi-user.target\n", 0o644)
        dispatcher = root / "etc/networkd-dispatcher"
        if dispatcher.is_dir():
            (dispatcher / "routable.d").mkdir(mode=0o755, exist_ok=True)
            changes[solo_hook_path] = (
                b"#!/bin/sh\nif [ -x /usr/local/bin/construct-solo-host.sh ]; then\n  /usr/local/bin/construct-solo-host.sh\nfi\nexit 0\n", 0o755)
    elif solo_host(url) is None:
        for stale in (solo_service_path, solo_hook_path):
            if stale.exists():
                removals.append(stale)
    had_solo_service = solo_service_path in removals
    try:
        for file, (data, mode) in changes.items():
            backups[file] = (file.read_bytes(), file.stat().st_mode & 0o777) if file.exists() else None
            atomic_write(file, data, mode)
        for stale in removals:
            backups[stale] = (stale.read_bytes(), stale.stat().st_mode & 0o777)
            if stale == solo_service_path:
                run(["systemctl", "disable", "construct-solo-host.service"], check=False, capture_output=True)
            stale.unlink(missing_ok=True)
        run(["systemctl", "daemon-reload"], check=True, capture_output=True)
        run(["systemctl", "enable", "--now", "construct-idle-report.timer"], check=True, capture_output=True)
        if solo_unit:
            run(["systemctl", "enable", "construct-solo-host.service"], check=True, capture_output=True)
    except Exception:
        if backups.get(units / "construct-idle-report.timer") is None:
            run(["systemctl", "disable", "--now", "construct-idle-report.timer"], check=False, capture_output=True)
        if solo_unit and backups.get(solo_service_path) is None:
            run(["systemctl", "disable", "construct-solo-host.service"], check=False, capture_output=True)
        for file, old in backups.items():
            if old is None:
                file.unlink(missing_ok=True)
            else:
                atomic_write(file, *old)
        if had_solo_service:
            run(["systemctl", "enable", "construct-solo-host.service"], check=False, capture_output=True)
        run(["systemctl", "daemon-reload"], check=False, capture_output=True)
        raise


if __name__ == "__main__":
    try:
        # Read strict UTF-8 bytes: Python stdin may otherwise use surrogateescape
        # and defer a damaged payload failure until helper files are encoded.
        enroll(json.loads(sys.stdin.buffer.read().decode("utf-8")), say=print)
        print("Guest enrolled; existing applications remain running.")
    except Exception as error:
        print("Guest enrollment failed: " + failure_message(error), file=sys.stderr)
        sys.exit(1)
