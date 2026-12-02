#!/usr/bin/env python3
import importlib.util
from pathlib import Path
import subprocess
import json
import socket
import ssl
import urllib.error
import tempfile
import unittest

spec = importlib.util.spec_from_file_location("adopt", Path(__file__).resolve().parents[1] / "bin/adopt-host.py")
adopt = importlib.util.module_from_spec(spec)
spec.loader.exec_module(adopt)


class GuestAdoptionTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        for directory in ["etc/construct", "etc/systemd/system", "usr/local/bin"]:
            (self.root / directory).mkdir(parents=True)
        (self.root / "etc/machine-id").write_text("a" * 32)
        self.config = self.root / "etc/construct/config.env"
        self.config.write_text("CONSTRUCT_SERVICE_AUTH_SCHEME=Bearer\nT3CODE='true'\nWORKSPACE_ROOT='/root/repos'\n")
        self.payload = dict(name="agent-vm", owner="PC\\alice", machineId="a" * 32,
                            serviceUrl="https://pc-2:7462", publicHost="pc-2", sshPort=2201,
                            certificate="certificate fixture", vmToken="secret fixture", files={"construct": "#!/bin/sh\n"})
        self.calls = []

    def run_command(self, args, **kwargs):
        self.calls.append(args)

    def test_enroll_preserves_apps_and_is_repeatable(self):
        for _ in range(2):
            adopt.enroll(self.payload, self.root, verify=lambda _: None, run=self.run_command)
        text = self.config.read_text()
        self.assertIn("T3CODE='true'", text)
        self.assertIn("WORKSPACE_ROOT='/root/repos'", text)
        self.assertEqual(text.count("CONSTRUCT_SERVICE_URL="), 1)
        self.assertEqual(text.count("CONSTRUCT_SERVICE_AUTH_SCHEME="), 1)
        self.assertIn("CONSTRUCT_SERVICE_AUTH_SCHEME=VmToken", text)
        self.assertEqual((self.config.parent / "vm-token").stat().st_mode & 0o777, 0o600)
        self.assertFalse(any("t3code" in " ".join(call) or "reboot" in call for call in self.calls))

    def test_wrong_guest_identity_writes_nothing(self):
        self.payload["machineId"] = "b" * 32
        with self.assertRaises(ValueError):
            adopt.enroll(self.payload, self.root, verify=lambda _: None, run=self.run_command)
        self.assertEqual(list(self.config.parent.iterdir()), [self.config])

    def test_host_verification_failure_writes_nothing(self):
        def refuse(_):
            raise ValueError("wrong host")
        with self.assertRaises(ValueError):
            adopt.enroll(self.payload, self.root, verify=refuse, run=self.run_command)
        self.assertEqual(list(self.config.parent.iterdir()), [self.config])

    def test_diagnostics_distinguish_failures_without_credentials(self):
        secret = "sensitive-token-fixture"
        errors = [
            (UnicodeDecodeError("utf-8", b"\xff", 0, 1, secret), "UTF-8"),
            (json.JSONDecodeError(secret, secret, 0), "JSON"),
            (urllib.error.HTTPError("https://host/" + secret, 401, secret, {}, None), "HTTP 401"),
            (urllib.error.URLError(socket.gaierror(-2, secret)), "resolve"),
            (urllib.error.URLError(TimeoutError(secret)), "timed out"),
            (urllib.error.URLError(ConnectionRefusedError(secret)), "refused"),
            (ssl.SSLCertVerificationError(secret), "certificate verification"),
            (subprocess.CalledProcessError(5, ["systemctl", secret], stderr=secret), "systemctl exit 5"),
            (RuntimeError(secret), "RuntimeError"),
        ]
        for error, expected in errors:
            with self.subTest(kind=type(error).__name__):
                message = adopt.failure_message(error)
                self.assertIn(expected, message)
                self.assertNotIn(secret, message)

    def test_command_line_reports_bad_utf8_without_echoing_payload(self):
        script = Path(__file__).resolve().parents[1] / "bin/adopt-host.py"
        result = subprocess.run(["python3", str(script)], input=b'{"vmToken":"sensitive-token-fixture", "files":"\xf5"}', capture_output=True)
        self.assertEqual(result.returncode, 1)
        self.assertIn(b"UTF-8", result.stderr)
        self.assertNotIn(b"sensitive-token-fixture", result.stderr)
        self.assertEqual(result.stdout, b"")

    def test_failed_timer_setup_restores_old_configuration_and_credentials(self):
        token = self.config.parent / "vm-token"
        token.write_text("old secret")
        original = self.config.read_bytes()
        def fail(args, **kwargs):
            if "enable" in args:
                raise subprocess.CalledProcessError(1, args)
        with self.assertRaises(subprocess.CalledProcessError):
            adopt.enroll(self.payload, self.root, verify=lambda _: None, run=fail)
        self.assertEqual(self.config.read_bytes(), original)
        self.assertEqual(token.read_text(), "old secret")
        self.assertFalse((self.config.parent / "service-ca.pem").exists())


class SoloHostPinTests(unittest.TestCase):
    """A *.mshome.net host name pinned to the Default Switch gateway when Windows' DNS answers with WSL's address."""
    URL = "https://pc.mshome.net:7462"
    BASE = "127.0.0.1 localhost\n127.0.1.1 agent-vm\n# kept comment\n198.51.100.9 other.example\n"

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        (self.root / "etc").mkdir()
        self.hosts = self.root / "etc/hosts"
        self.hosts.write_text(self.BASE)
        self.hosts.chmod(0o644)
        self.probed = []

    def pin(self, url=None, gw="192.0.2.1", dns="203.0.113.20", answering=("192.0.2.1", 7462)):
        def probe(address, port):
            self.probed.append((address, port))
            return (address, port) in [answering] if answering else False
        return adopt.pin_solo_host(url or self.URL, self.root, gateway=lambda: gw, resolve=lambda host: dns, probe=probe)

    def test_unreachable_dns_answer_is_pinned_to_the_gateway(self):
        self.assertEqual(self.pin(), "192.0.2.1")
        self.assertEqual(self.hosts.read_text(), self.BASE + "192.0.2.1 pc.mshome.net # construct-solo-host\n")
        self.assertEqual(self.hosts.stat().st_mode & 0o777, 0o644)
        self.assertEqual(self.probed[0], ("203.0.113.20", 7462))
        # A new gateway (Windows restarted) replaces the pin; still one.
        self.assertEqual(self.pin(gw="192.0.2.129", dns="192.0.2.1", answering=("192.0.2.129", 7462)), "192.0.2.129")
        self.assertEqual(self.hosts.read_text(), self.BASE + "192.0.2.129 pc.mshome.net # construct-solo-host\n")

    def test_working_or_gateway_answers_and_other_hosts_change_nothing(self):
        self.assertIsNone(self.pin(dns="192.0.2.77", answering=("192.0.2.77", 7462)))
        self.assertIsNone(self.pin(dns="192.0.2.1"))
        self.assertIsNone(self.pin(answering=None))
        self.assertIsNone(self.pin(gw=None))
        self.assertIsNone(self.pin(url="https://pc-2:7462"))
        self.assertIsNone(self.pin(url="https://engine.example:7462"))
        self.assertEqual(self.hosts.read_text(), self.BASE)

    def test_unresolvable_name_is_pinned_when_the_gateway_answers(self):
        self.assertEqual(self.pin(dns=None), "192.0.2.1")

    def test_default_gateway_reads_the_ipv4_default_route(self):
        class Out:
            stdout = "default via 192.0.2.1 dev eth0 proto dhcp src 192.0.2.50 metric 100\n"
        self.assertEqual(adopt.default_gateway(run=lambda *a, **k: Out()), "192.0.2.1")
        Out.stdout = ""
        self.assertIsNone(adopt.default_gateway(run=lambda *a, **k: Out()))

    def prepare(self, url=None):
        for directory in ["etc/construct", "etc/systemd/system", "usr/local/bin", "etc/networkd-dispatcher"]:
            (self.root / directory).mkdir(parents=True, exist_ok=True)
        (self.root / "etc/machine-id").write_text("a" * 32)
        (self.root / "etc/construct/config.env").write_text("T3CODE='true'\n")
        return dict(name="agent-vm", owner="PC\\alice", machineId="a" * 32, serviceUrl=url or self.URL, publicHost="pc", sshPort=2201,
                    certificate="certificate fixture", vmToken="secret fixture",
                    files={"construct": "#!/bin/sh\n", "construct-solo-host.sh": "#!/bin/sh\n"})

    def solo(self, order=None):
        def pin(url, root):
            if order is not None:
                order.append("pin")
            return adopt.pin_solo_host(url, root, gateway=lambda: "192.0.2.1", resolve=lambda h: "203.0.113.20",
                                       probe=lambda a, p: a == "192.0.2.1")
        return pin

    def test_enroll_pins_before_contacting_the_host_and_installs_the_boot_check(self):
        payload = self.prepare()
        order, said, calls = [], [], []
        adopt.enroll(payload, self.root, verify=lambda _: order.append("verify"), run=lambda args, **k: calls.append(args),
                     solo=self.solo(order), say=said.append)
        self.assertEqual(order, ["pin", "verify"])
        self.assertIn("192.0.2.1 pc.mshome.net # construct-solo-host", self.hosts.read_text())
        self.assertEqual(len(said), 1)
        self.assertNotIn("secret", said[0])
        self.assertTrue((self.root / "usr/local/bin/construct-solo-host.sh").exists())
        self.assertTrue((self.root / "etc/systemd/system/construct-solo-host.service").exists())
        hook = self.root / "etc/networkd-dispatcher/routable.d/50-construct-solo-host"
        self.assertEqual(hook.stat().st_mode & 0o777, 0o755)
        self.assertIn(["systemctl", "enable", "construct-solo-host.service"], calls)

    def test_failed_host_verification_after_the_pin_restores_hosts(self):
        payload = self.prepare()
        self.hosts.chmod(0o640)
        def verify(_):
            self.assertIn("# construct-solo-host", self.hosts.read_text())
            raise adopt.EnrollmentError("host returned a different VM identity")
        with self.assertRaises(adopt.EnrollmentError):
            adopt.enroll(payload, self.root, verify=verify, run=lambda args, **k: None, solo=self.solo())
        self.assertEqual(self.hosts.read_text(), self.BASE)
        self.assertEqual(self.hosts.stat().st_mode & 0o777, 0o640)
        self.assertFalse((self.root / "etc/systemd/system/construct-solo-host.service").exists())

    def test_failed_systemctl_after_the_pin_restores_hosts(self):
        payload = self.prepare()
        def fail(args, **kwargs):
            if args[:2] == ["systemctl", "enable"]:
                raise subprocess.CalledProcessError(1, args)
        with self.assertRaises(subprocess.CalledProcessError):
            adopt.enroll(payload, self.root, verify=lambda _: None, run=fail, solo=self.solo())
        self.assertEqual(self.hosts.read_text(), self.BASE)
        self.assertFalse((self.root / "etc/systemd/system/construct-solo-host.service").exists())
        self.assertFalse((self.root / "etc/networkd-dispatcher/routable.d/50-construct-solo-host").exists())

    def test_other_engine_installs_no_solo_unit_and_drops_a_stale_pin(self):
        payload = self.prepare("https://engine-host:7462")
        self.hosts.write_text(self.BASE + "192.0.2.1 pc.mshome.net # construct-solo-host\n")
        calls = []
        adopt.enroll(payload, self.root, verify=lambda _: None, run=lambda args, **k: calls.append(args))
        self.assertEqual(self.hosts.read_text(), self.BASE)
        self.assertFalse((self.root / "etc/systemd/system/construct-solo-host.service").exists())
        self.assertFalse((self.root / "etc/networkd-dispatcher/routable.d/50-construct-solo-host").exists())
        self.assertNotIn(["systemctl", "enable", "construct-solo-host.service"], calls)

    def test_failed_adoption_puts_back_a_stale_pin_it_removed(self):
        payload = self.prepare("https://engine-host:7462")
        pinned = self.BASE + "192.0.2.1 pc.mshome.net # construct-solo-host\n"
        self.hosts.write_text(pinned)
        def verify(_):
            raise adopt.EnrollmentError("host returned a different VM identity")
        with self.assertRaises(adopt.EnrollmentError):
            adopt.enroll(payload, self.root, verify=verify, run=lambda args, **k: None)
        self.assertEqual(self.hosts.read_text(), pinned)


if __name__ == "__main__":
    unittest.main()
