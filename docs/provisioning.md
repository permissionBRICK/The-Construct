# Provisioning

How a running VM gets turned into a ready agent box — from the Windows host with
`Provision-AgentVM.ps1`, or directly on the VM with the non-interactive `bin/provision.sh`.

## Provision from a Windows host

`Provision-AgentVM.ps1` provisions a *running* VM and configures your host. It's called
automatically by `Create-AgentVM.ps1`, but you can also run it standalone against any
reachable autoinstall VM.

What it does:

1. Packs this repo folder into a `tar.gz` (excludes `.git`, `*.iso`, the host-only
   `.construct-settings.json`, and the secret-bearing `.construct-backup/`). For service-managed VMs,
   first plan the source transport: a released commit can come from the host cache, with a ZIP overlay
   for modified, added and deleted files; an upload is packed after SSH reachability is established.
2. Waits for the VM on its SSH port (`-SshPort`, default 22), re-prompting for the hostname
   if it can't connect.
3. Picks how to connect:
   - **Re-provision fast path** — if the root key from a previous run is saved on this host
     (`~\.ssh\<-LocalKeyName>`, default `agent_vm_ed25519`) and still authorizes `root` on
     the VM, it's used for the whole
     run. Every command then runs directly as `root` (no bootstrap key, no agent password, no
     `sudo`) and the VM's root key is left untouched (`SETUP_ROOT_SSH_KEY=false`, not regenerated).
   - **Bootstrap path (fallback)** — otherwise connect as `agent` with the committed bootstrap key
     (`keys/bootstrap_ed25519`), which the autoinstall ISO authorized; if it isn't authorized yet
     (hand-installed or freshly recreated VM), it's installed via the seed password, falling back
     to PuTTY instructions. The seed password is used for `sudo` on this path.
4. Uploads the archive to `/opt/construct/repo` and runs `bin/provision.sh` (directly as `root`
   on the fast path, otherwise via `sudo`). With the remote source cache, the guest instead
   fetches and verifies the ZIP, applies any local overlay in its staging tree, and swaps it
   into `/opt/construct/repo` before the same configuration and
   `provision.sh` steps. Auto mode falls back to the original upload if caching fails.
5. Obtains the root SSH private key — reuses the saved copy on the fast path, otherwise retrieves
   the one the VM generated.
6. Removes the bootstrap public key from the `agent` user's `authorized_keys` (the fast path never
   installs it, but still strips any leftover copy from a failed/manual prior run).
7. Configures the Windows host: `~\.ssh\` (private key, `known_hosts`, and a `Host` entry in
   `~\.ssh\config` for `-HostAlias`, carrying a `Port` line when `-SshPort` isn't 22) and
   sets `remote.SSH.remotePlatform` in VS Code so Remote-SSH connects to that alias
   (`agent-vm` by default) as `root` without prompts; then, on a full install/reinstall,
   reboots the VM. The `Host` block is replaced **per alias**, so several instances coexist
   in one `~\.ssh\config`.
   A reprovision of an already-provisioned VM is left running — every provisioning step
   applies its change live (services are restarted, config is re-read, no kernel is
   replaced) — unless the VM itself reports a pending reboot (`/var/run/reboot-required`,
   e.g. a project command installed a new kernel).

From a checkout of this repo on Windows:

```powershell
# defaults: VmHost=agent-vm.mshome.net, HostAlias=agent-vm, root as the VS Code user
.\Provision-AgentVM.ps1

# or override anything:
.\Provision-AgentVM.ps1 -VmHost agent-vm.mshome.net -HostAlias agent-vm `
    -AiTools "opencode,claude-code" -Projects "default"
```

Requires the Windows 10/11 OpenSSH client (`ssh`, `scp`, `ssh-keygen`) and
`tar.exe` — all bundled with current Windows; no Posh-SSH dependency. After it finishes,
connect with `ssh agent-vm` (or `ssh <-HostAlias>`) or via the VS Code Remote Explorer.

### Which VM it targets

Five parameters say *which machine, under which name*. All of them default to the single-VM
install, so a plain `.\Provision-AgentVM.ps1` is byte-for-byte the run it always was:

| Param | Default | Meaning |
|---|---|---|
| `-VmHost` | `agent-vm.mshome.net` | The address this PC dials. On a remote install it's the host service's address, not a `.mshome.net` name. |
| `-SshPort` | `22` | Threaded into every `ssh`/`scp` call. A non-22 port also adds the `Port` line to the `~\.ssh\config` block and switches `known_hosts` to the bracketed `[host]:port` form. |
| `-HostAlias` | `agent-vm` | The `Host` block written to `~\.ssh\config`, and the name VS Code Remote-SSH connects by. |
| `-LocalKeyName` | `agent_vm_ed25519` | The file name under `~\.ssh\` the VM's root key is saved as. Named instances use `construct_<name>_ed25519`. |
| `-ConfigBranch` | *(empty → derived)* | The [config-sync](config-sync.md) branch this VM's host-side store lives on. Empty derives it from `-HostAlias`: `agent-vm` → `vm`, anything else → `vm-<alias>`. Pass it explicitly only when a registry entry names a branch that differs from that derivation. |

These settings apply **only** when the VM lives on a [remote host](remote-host.md); while
empty they add nothing to the environment `bin/provision.sh` sees, so a local VM's
provisioning command, log and `config.env` are unchanged by their existence:

| Param | Reaches the guest as | Meaning |
|---|---|---|
| `-ServiceUrl` | `CONSTRUCT_PAYLOAD_HASH` | *(empty)* | Set by the host engine: the sha256 of the source archive it provisioned with. Recorded in `/etc/construct/provisioned.env` when given |
| `CONSTRUCT_DESIRED_HASH` | *(empty)* | Set by the host engine: the hash of the settings and profile selection it applied. Recorded in `provisioned.env` when given |
| `CONSTRUCT_CHANNEL` | *(empty)* | Set by the host engine: its release channel. Recorded in `provisioned.env` when given |
| `CONSTRUCT_SERVICE_URL` | The `constructd` base URL. Non-empty is what switches the guest into remote mode (service-backed `construct expose`, idle heartbeat timer). |
| `-InstanceName` | `CONSTRUCT_INSTANCE_NAME` | This VM's name on that service — the `{name}` in `/api/v1/vms/{name}/…`. |
| `-VmTokenB64` | `CONSTRUCT_VM_TOKEN_B64` | The VM-scoped token (base64), written by `provision.sh` to `/etc/construct/vm-token` (mode `0600`). |
| `-SourceMode` | client only (default `auto`) | `auto` fetches the released commit and uploads local changes as an overlay, up to 5,000 files / 64 MiB uncompressed, falling back to the full tar if unavailable or refused; `cache` sends the commit without local changes and fails on cache errors; `upload` uses the original tar. Ignored for local transport; `-IncludeGit` selects upload. |
| `-SourceEnsureTimeoutSec` | client only (default `900`) | Deadline for waiting on a source job. Unreachable service polls fall back after three consecutive failures. |

The token is a one-time secret and is treated as one: it is passed as a parameter *value*,
never printed, echoed or logged, and never placed on an argument list on either machine —
it travels to the guest over ssh's **stdin** into a `0600` file that the remote shell reads
back into the environment and deletes when provisioning ends, whatever the exit code.
`bin/provision.sh` still reads the variable from its environment exactly as before.

> SECURITY: the bootstrap key in `keys/` is intentionally committed so a fresh autoinstall VM
> can be provisioned unattended. Treat it as burned — it's removed from the VM's
> `authorized_keys` at the end of provisioning, but anyone with the repo can log into an
> un-provisioned VM as `agent`. The retrieved root private key grants full VM access and is
> written to `~\.ssh\`.

### Project selection menu

`Provision-AgentVM.ps1` (and `Auto-Install.ps1`) shows an interactive checkbox menu of the
`projects/*.json` profiles — Up/Down to move, Space to toggle, Enter to activate a row — with
every loaded profile selected by default, plus rows to open the `projects/` folder in Explorer
and to continue. The list refreshes in place if you drop a new profile into the folder while
the menu is open. With no profiles present it still shows, noting the VM will be built from the
default blank config. Pass `-Projects` to skip the menu. The non-interactive `provision.sh`
takes them via `PROJECTS=`. See [Project profiles](projects.md) for the profile format.

### When provisioning steps fail

A run whose VM steps failed (first install, reinstall or reprovision) ends with the result
screen: the failed steps, and a prompt that tells an AI coding agent which step failed and
where its log is. Before the final *Press Enter to exit*, an arrow-key menu offers:

- **Autofix it** (the default) — pick an agent, then a model, and that agent's own
  interactive session opens on the VM, in this same console, with the prompt as its first
  message:

  | Agent | Runs | Models | Leave with |
  |---|---|---|---|
  | Claude Code | `claude` | its default, Opus, Fable (the latest of each), or a typed name | `/exit` |
  | Codex | `codex` | its default, the latest GPT Astra or Sol model, or a typed name | `/quit` |
  | OpenCode | `opencode --prompt` | its default, or a typed `provider/model` | `/exit` |

  The console connects with `ssh -t` through the `~\.ssh\config` alias the run wrote (waiting
  up to two minutes while a freshly installed VM reboots) and starts
  `bin/construct-agent-fix.sh`. The agent starts working on the prompt right away, as root
  in the workspace root (`/root/repos`) and in the same permission mode Construct configures
  for it. You watch it work, answer its questions and keep talking to it until the problem
  is fixed; leaving the agent returns to the console and its *Press Enter to exit*.
  Provisioning marks the workspace root as trusted for Claude Code and Codex, so neither
  opens with a folder-trust question. "Latest Astra/Sol" is looked up on the VM in Codex's
  model catalog (`codex debug models`), so the newest model of that family is used without
  a Construct update; when the catalog has none, Codex's default model runs.
- **Copy the prompt** — puts the prompt on the clipboard, for an agent you start yourself.
- **Close** — neither.

The menu needs a console someone can answer. With redirected input it is skipped, and the
run ends exactly as before. A run that failed before any VM step reported (a host-side
error) shows no prompt and no menu.

On a host that provisions VMs itself (the engine), no one has to be at a console: the engine starts
the same kind of agent on the VM by itself with `bin/construct-repair-agent.sh`, the headless
counterpart of `construct-agent-fix.sh`. It reads the prompt in `config/repair-prompt.md` plus what
failed and starts it as a T3 Code thread in the VM (project "Construct repair"), which T3 Desktop opens by
itself on the PC that started the job, and the client's failed job opens in T3 Code anywhere; the user follows
and answers it there. With the host setting
`repair.chat`, or without a running T3 Code on the VM, it runs Claude Code (or Codex, or OpenCode, in
the order `AI_TOOLS` names them) directly without question, plan or permission prompts, and the user
answers in the client under the failed job. Either way the script reports what the agent says as
JSON lines. The agent fixes what it can and asks in plain text only for a real choice, a trade-off or
a suspected Construct bug. When it says the cause is fixed, the engine runs the job again once. See
`service/README.md`, *The repair agent*.

A VM that is off is no failure on the engine. A reprovision or update the user asks for (the client's Update or
Reprovision, a Retry) starts it first, in the job's first step *Starting the VM*, with the same rules as the Start button,
waits up to five minutes for it to answer over SSH, provisions it and leaves it running. A start the host refuses (too
little free memory, say) fails the job with that reason, and a VM that does not answer in time fails it with "The VM
started but did not answer over SSH within 5 minutes"; no repair agent starts for either. The engine's own reprovisions,
after an update the host ran by itself and an admin's reprovision of every VM on a host, never start a VM: one that is off
is skipped and its update stays due. See `service/README.md`, *Provisioning from the engine*.

Signing in to the coding agents works the same way, without a console: the client's Sign in has the engine run
`bin/construct-agent-sign-in.py <agent>` on the VM, which starts the agent's own sign-in under a pseudo-terminal
(`claude auth login`, `codex login --device-auth`, `opencode auth login`, `agy acp --login`) and reports the
terminal's text; what the user types goes to it. Each runs with `BROWSER` set to `bin/construct-sign-in-browser.sh`,
which hands the link the CLI would open to the script; where that link returns to a loopback port on the VM, a
device agent forwards the port from the PC and opens the link, and the sign-in ends without a pasted code (Codex
then runs `codex login`). The Antigravity sign-in lands in
`~/.gemini/antigravity-cli/antigravity-oauth-token` and is copied into T3 Code's private Antigravity home, so the
terminal and T3 Code share one sign-in. `--status` prints whether each installed agent is signed in; the usage
report sends it with the versions. See `service/README.md`, *Signing in to the coding agents*.

## Non-interactive provisioner (`bin/provision.sh`)

`bin/provision.sh` is the VM-side, no-prompt counterpart to `ui-setup.sh`. It's what the
PowerShell script invokes, and you can also run it directly over SSH or in cloud-init. It
reads all inputs from environment variables (with sensible defaults) and runs the full chain:
`bootstrap.sh` → write `config.env` → VM service token (remote only) → root SSH key →
`install-ai-tools.sh` → the `construct` CLI (`project`/`notify`/`expose`, plus the forward
spool) → the activity-heartbeat timer (remote only) → `generate-runtime-config.sh` →
`install-sdks.sh` → check out repos → `run-provision-commands.sh` → start the service →
VS Code server/serve-web/tunnel.

```bash
sudo env \
  AI_TOOLS=opencode,claude-code,codex \
  PROJECTS=names,separated,by,comma \
  AGENT_NAME=agent-vm-01 \
  CLAUDE_USER=root \
  bash /opt/construct/repo/bin/provision.sh
```

Recognized variables:

| Variable | Default | Purpose |
|----------|---------|---------|
| `AGENT_NAME` | — | Name of this agent VM |
| `PROJECTS` | — | Comma-separated project profiles to activate |
| `SSH_USER` | — | Seed SSH user |
| `AI_TOOLS` | `opencode,claude-code,codex` | Agent CLIs to install and configure: `claude-code`, `codex`, `opencode`, `antigravity`; `none` for none. One left out is not uninstalled, only no longer updated or configured, and T3 Code's provider for it is turned off. The engine sets it from the VM's coding agents. |
| `ALLOW_HOST_PACKAGES` | `true` | Install the `hostPackages` project profiles declare. `false` only warns; it is not a sandbox, since `provisionCommands` run as root anyway. |
| `WORKSPACE_ROOT` | `/root/repos` | Where project repos are cloned |
| `CLAUDE_USER` | `root` | User Claude Code's CLI and VS Code extension settings are written for |
| `SETUP_ROOT_SSH_KEY` | `true` | Generate a root SSH key |
| `INSTALL_SDKS` | `true` | Install the merged project runtimes |
| `CHECKOUT_PROJECTS` | `false` | Clone the selected projects' repos |
| `CHECKOUT_JOBS` | `0` | Simultaneous project checkouts: `0` = all independent repos; positive number = concurrency limit |
| `PROVISION_JOBS` | `0` | Simultaneous project command groups after checkout: `0` = all independent profiles; `1` = sequential; commands within each profile stay ordered |
| `START_SERVICE` | `true` | Start the `construct` service |
| `REBOOT_AFTER_PROVISION` | `false` | Set by the host when it reboots the VM right after this run (the bootstrap path). The resume of interrupted T3 Code threads then waits for that boot, see [Resuming interrupted T3 Code threads](#resuming-interrupted-t3-code-threads) |
| `VSCODE_SERVER` | `true` | Install the VS Code CLI / server for Remote-SSH |
| `VSCODE_SERVE_WEB` | `true` | Autostart browser-based `code serve-web` |
| `VSCODE_TUNNEL` | `false` | Opt in to also set up + register a `code tunnel` |
| `DOCKER_REGISTRY_MIRRORS` | `https://mirror.gcr.io` | Docker registry mirrors, merged into the VM's `/etc/docker/daemon.json` by `bootstrap.sh` (other settings and mirrors already listed are kept; Docker reloaded only on change). Docker tries mirrors in order and falls back to Docker Hub, so the default keeps every Hub pull working on a network that blocks the Hub outright -- the console gateway's guacd, project builds, `construct-local`'s base image. Comma- or space-separated URLs (a company Nexus, for instance); `none` leaves Docker alone. Empty keeps the VM's saved choice (`-DockerRegistryMirrors` on the provisioner) |
| `CLAUDE_PARTIAL_STREAMING` | `true` | Patch the Claude Code extension so it streams partial assistant messages over Remote-SSH (stock disables this on remote, so the chat panel looks frozen until each turn finishes). `false` keeps stock |
| `MIC_PASSTHROUGH` | `false` | Patch the Claude Code extension for microphone passthrough (recorder shim + chat-mic gate) so the chat mic button is present on first start after a (re)provision. Opt-in; mirrors the control panel's mic toggle |
| `T3CODE` | `false` | Opt in to the T3 Code web GUI (the `t3` npm package): installs the CLI and autostarts the `t3code-serve` service on `T3CODE_HOST:T3CODE_PORT` (default `0.0.0.0:5177`). Empty keeps the VM's saved choice, so a console reprovision never flips an enabled T3 Code off; `false` stops a previously deployed service. Mirrors the control panel's settings toggle |
| `T3CODE_CHANNEL` | `stable` | Install channel for the `t3` npm package: `stable` tracks `@latest` (released version); `nightly` tracks `@nightly` (latest CI build, may break). Empty keeps the VM's saved choice. Mirrors the control panel's channel dropdown |
| `T3CODE_HTTPS` | `true` | **Preference**: serve the T3 Code web GUI over **HTTPS** from the VM. `bin/setup-t3-https.sh` installs nginx, issues a certificate from a local CA (`/etc/construct/tls/`) and reverse-proxies `T3CODE_HTTPS_PORT` to the plain `t3 serve` port. A browser only exposes `getUserMedia` on a secure origin, so T3's in-browser microphone needs it. Empty keeps the VM's saved choice; `false` removes the proxy (plain HTTP keeps working either way). A failed setup (offline apt, nginx refused to start) keeps this `true` so the next provision retries -- what is actually being served is `T3CODE_PUBLIC_BASE_URL` below |
| `T3CODE_HTTPS_PORT` | `5178` | TLS listen port for the proxy above. Must differ from `T3CODE_PORT`, which stays plain HTTP for local tooling (pairing-token mint, `t3` CLI) |
| `T3CODE_PUBLIC_BASE_URL` | *(written by `setup-t3-https.sh`)* | **Effective origin, and the readiness signal**: written only when the TLS proxy actually came up, cleared on every failure path. Everything that advertises or opens a URL -- the patched T3 server's pairing links and startup output, the control panel's probe and pairing scripts, the console banner -- keys off THIS, so a VM whose proxy failed degrades to plain HTTP instead of pointing at a dead listener. E.g. `https://agent-vm.mshome.net:5178` (`CONSTRUCT_EXTERNAL_HOST` when set, else `$(hostname).mshome.net`). Absent or empty = today's plain-HTTP behaviour. Don't hand-edit: it is regenerated on every provision |
| `T3CODE_PROXY_URL` | *(not set)* | The address the user reaches this VM's T3 Code at through their **own reverse proxy**, e.g. `https://t3.example.net:8443`: an http(s) origin with an optional port, no path, query or fragment. The pairing scripts mint an extra link for it (kind `proxy`, listed first; `pairUrl` stays the forwarded link), the phone pairing QR code uses it, and **Open T3 Code** offers it first. Not a provisioning input: provisioning never writes or clears it. It lives only in this file, set from the control panel (Settings → Access & services, applied live over SSH) or on the VM with `construct config set t3-proxy-url <url>`, and the config backup carries it across a reinstall. See [Key vault: your own proxy](key-vault.md#your-own-proxy-for-t3-code-and-the-approval-page) |
| `T3CODE_PATCHED` | `false` | Optional patched T3 source build. The legacy `T3CODE_LIMIT_RESUME` key is still read. When true, resolve the channel's exact Git tag and build the VM server and unsigned Windows Desktop installer together. Both gain live cursor-safe voice input (mic button, level ring, and Alt+Q) that the T3 client records itself, with Construct's host microphone bridge as a selectable fallback, plus Construct integration and OpenCode monitoring. Requires about 15 GiB free for the first build (wine, the pnpm store, electron and the Rust Windows target all still have to land); a rebuild with that toolchain already present needs about 6 GiB, and `T3CODE_BUILD_MIN_FREE_GIB=<n>` overrides the check. Before the check, the build the installed server runs from loses only regenerable output (Windows cross-compile targets, cargo intermediates, desktop/web output; its source, server bundle and `node_modules` stay because the server imports `node-pty` at run time), and any other superseded build is removed whole. The patch is applied exactly when it fits; when upstream only moved the surrounding lines it is applied with context fuzz (logged); only a genuine conflict in a patched section fails the build, naming the files, and the previously installed build stays in place. Unchanged T3/Construct builds are skipped |
| `SMB_SHARE` | `true` | Run an SMB server sharing `WORKSPACE_ROOT` to the host |
| `SMB_USER` | `dev` | SMB login name (file access on the share runs as root) |
| `SMB_SHARE_NAME` | `repo` | Share name in the UNC path `\\<vm>\<name>` |
| `SMB_PASSWORD` | _generated_ | Generated once and persisted; reused on reprovision |
| `SWAP_SIZE_GB` | `auto` | Size of the guest's swap file `/swap.img` in GiB: `auto` is half the RAM rounded to whole GiB (at least 1, at most 8), `0` removes the file, a whole number 1–128 sets it. zswap is switched on with it. Empty keeps the VM's saved choice. See [Swap file](#swap-file) |
| `ALLOW_LOW_DISK` | `false` | Provision even when the free-disk preflight says the VM disk is full (see below) |
| `CONSTRUCT_EXTERNAL_HOST` | *(empty → `$(hostname).mshome.net`)* | The address **clients** use to reach this VM. Everything the guest prints — the console banner, the serve-web/OpenCode URLs, the SMB UNC — is built from it instead of concatenating a Hyper-V name. Empty reproduces the historical output byte for byte |
| `CONSTRUCT_EXTERNAL_SSH_PORT` | `22` | The port clients use for SSH, for the same printed URLs |
| `CONSTRUCT_SERVICE_CA_B64` | *(empty)* | Base64 PEM for the host service; provision installs it as the guest's service CA. |
| `CONSTRUCT_SERVICE_CA_FILE` | `/etc/construct/service-ca.pem` | CA file used by guest service requests. |
| `CONSTRUCT_VERSION` | *(empty)* | Installed commit recorded in provisioning metadata and guest reports; distinct from checkout source identity. |
| `CONSTRUCT_SERVICE_URL` | *(empty)* | Base URL of the `constructd` [host service](remote-host.md). **Empty means local mode**: no service, `construct expose` uses the guest spool, and no idle-heartbeat timer is installed |
| `CONSTRUCT_INSTANCE_NAME` | lowercased `hostname` | This VM's instance name on that service |
| `CONSTRUCT_VM_TOKEN_B64` | *(empty)* | The VM-scoped token, base64. Written to `/etc/construct/vm-token` (`0600`); never echoed, logged or stored in `config.env` |
| `CONSTRUCT_IDLE_REPORT_INTERVAL_SEC` | `60` | Period of the activity heartbeat (`construct-idle-report.timer`). Must be 5–3600; anything else falls back to 60 |

### Git credential preflight

On an initial install, the Windows installer first checks HTTP(S) repositories
with anonymous `git ls-remote` (20-second timeout). Public repositories need no
credential prompt. A `-ConfigRepo` source is checked and cloned before project
selection, so imported profiles contribute their repositories to the same
credential session. SSH repositories do not use this username/token flow.

For each host that refuses anonymous access, the **Git credentials for cloning
project repos** screen accepts a username and token, verifies them live, and
shows pass/fail. Rejected credentials show Git's stderr with secrets redacted and
this hint: “Possibly a wrong password. GitLab and GitHub with two-factor or SSO
require a personal access token instead of the password.” You can retry
immediately or press Enter at the username prompt to **skip this host**. Each
entry is tried against all remaining hosts. Successful hosts retain that
credential; retries only target the remainder, allowing different credentials
per host. Skipped
hosts' project clones are omitted for that provision; other hosts continue.
A skipped config repository cannot supply profiles until it is accessible.
Credentials verified for a config host are reused and checked against its
selected project repositories, too.

Reinstall, reprovision and add-config on an existing VM do not prompt for clone
credentials. Add-config without a VM is an initial install and can prompt.
Only an anonymous HTTP(S) refusal prints a note that checkout will use the VM's
stored credentials and the panel will report missing credentials. Restoring a
backup with `.git-credentials` continues to reuse it. An inaccessible config
source is linked for later PC sync, but its profiles cannot be imported on the
PC without access; the installer continues with available profiles. There is
no transfer from Windows Credential Manager into the VM.

For unattended runs, `-GitCloneCredentialsB64` uses the same live verification;
a rejected or missing credential for a required host is a clear error, never a
prompt. Only verified entries for private repositories encountered in this run are
forwarded; unused entries for public or unselected repositories are omitted. The payload remains UTF-8, newline-separated
`<proto>://<url-encoded-user>:<url-encoded-token>@<host>`, base64-encoded in
`GIT_CLONE_CREDENTIALS_B64`. Explicit skips travel separately as
`GIT_CLONE_SKIP_HOSTS_B64` (base64 newline-separated HTTP(S) origins).

The PC runs Git with terminal prompting and inherited authentication settings
disabled. TLS trust/backend and Git-configured proxy settings are preserved in
a protected temporary file; credentials reach Git through a child-process-only
`GIT_ASKPASS`.
The guest's temporary credential-store file stays mode `0600`, and the one-shot
checkout helper resets inherited helpers before reading that file. Persistence
inside the VM still follows the existing `GIT_CREDENTIAL_STORE` setting. No token
is saved to Windows Credential Manager. See [config sync](config-sync.md) for
later PC authentication.

### Reflink-seeded worktrees

Every (re)provision installs a git `post-checkout` hook through the system git template and
into existing checkouts under `WORKSPACE_ROOT`. On the XFS root of new VMs it seeds each new
`git worktree add` with reflink copies of the main worktree's build outputs and dependencies;
on ext4 it does nothing. See [worktrees.md](worktrees.md).

### Swap file

Every (re)provision runs `bin/setup-swap.sh` with `SWAP_SIZE_GB`, right after it writes
`config.env` so the installs that follow already have swap. Without swap, a guest that runs
out of RAM for a moment (four builds at once, or a hypervisor that is slow to give memory
back) can only kill processes; with swap it gets slow for a while instead, and memory that
nothing touches (idle agent sessions, finished threads, language servers) can move out of
RAM.

- The file is `/swap.img`, the name Ubuntu's installer uses for its own swap file. A guest
  that already has one gets it resized rather than a second file; other swap (partitions,
  zram, other files) is left alone. It is listed in `/etc/fstab`, so it comes back at boot.
- `auto` (the default) is half the RAM, rounded to whole GiB, at least 1 and at most 8 GiB:
  6 GiB on a 12 GiB VM. `auto` follows the RAM at the next provision after a resize.
- zswap is switched on with the file and kept on across reboots by
  `/etc/tmpfiles.d/construct-zswap.conf`: pages on their way to swap are first kept
  compressed in RAM, so a lot of swapping never reaches the disk. `0` removes the file, its
  fstab line and that entry.
- A size change switches the old file off first, which moves its pages back into RAM. When
  they do not fit, the old file stays as it is with a warning and the next provision tries
  again. A file is only created or grown while the disk keeps at least 2 GiB and 10 % of its
  size free; otherwise the step warns and leaves the swap file as it is.
- The OOM guard below still decides who goes first if RAM and swap both run out.
- In the Construct app it is **Swap file** on the VM's Settings, Resources tab: `auto` or a whole
  number 0–128, stored in the VM's desired state on its engine (`swapSizeGb`) and applied at the
  next reprovision. The engine refuses any other value. An install moved over from the old client
  keeps its `swapSizeGb`.

### Out-of-memory ranking

Every agent session and everything it starts (builds, tests, headless browsers) runs in the
cgroup of the unit that hosts it: `t3code-serve`, `codex-app-server` or `opencode-serve`. Those
units set `OOMPolicy=continue`, so when the kernel OOM-kills one process in them, only that
process dies. systemd's default (`stop`) would stop the whole unit and every session with it.

`construct-oom-guard.service` sets which process the kernel picks. Every 2 seconds it sets
`oom_score_adj` in those units to -200 for the T3 server and -100 for `claude`, `codex` and
`opencode` processes. Everything else in the units is lifted to at least 0, because children
inherit their parent's lowered value on fork. So the kernel takes a build or a browser first, and
the agent can start it again. The values are moderate on purpose: a leaking T3 server that
grows past about a fifth of RAM still outranks an ordinary build, gets killed and is restarted.
Processes outside the agent units are not touched.

### pkill and pgrep never match the calling shell

Claude Code, Codex and OpenCode run each command as `bash -c '<the whole command>'`. With the
stock tools, `pkill -f <pattern>` matches that shell as well and kills it: the target dies too,
but the rest of the command never runs and the agent gets only an exit code (144 in Claude
Code). Likewise `pgrep -f <pattern>` reports the shell as a match.

So every (re)provision installs `/usr/local/bin/pkill`, `pgrep` and `pidwait`. They run the
procps tools with `--ignore-ancestors`, which skips the calling process and every process
above it: the shell, the agent CLI and the T3 server. Other processes match as before. A file
already at one of those paths that The Construct did not install is left alone. With procps-ng
older than 4.0.3, which lacks the option, the stock tools stay in place.

### Resuming interrupted T3 Code threads

A reprovision usually restarts the T3 Code server, and a reinstall replaces the VM. Both end
the turn of every busy thread and kill what it was running in the background, such as Monitor
watchers, background shells, waiters and dev servers. T3 keeps that background state only in
memory, so after the restart nothing shows that a thread was still working.

So provisioning records the busy threads before anything restarts and tells them afterwards:

1. When T3 is running, the step after the disk check, `Recording busy T3 Code threads`, writes
   every thread with a running turn, or with background agents or watchers alive, to
   `/var/lib/construct/t3-resume.json`. Threads that wait for an approval or an answer, and
   threads that are done, are left out. If T3 does not answer within a minute, the step prints
   a warning and provisioning goes on.
2. When the run ends, successfully or not, `Scheduling the resume of interrupted T3 Code
   threads` starts `construct-t3-resume.service`. The service waits until the run is over and
   T3 answers. Then it sends each recorded thread a message that says the VM was reprovisioned
   and its processes and watchers are gone, and asks it to restart the ones it still needs and
   continue.
3. When the host reboots the VM after the run, the resume waits for the next boot instead. The
   host passes `REBOOT_AFTER_PROVISION=true` on the bootstrap path, which always ends with a
   reboot, and the guest also holds the resume when `/var/run/reboot-required` exists. The
   service is enabled and runs at boot whenever the file exists.

A recorded thread gets no message when the T3 server kept running through the provision, since
its turn and background work survived. It also gets none when someone sent it a message after
the snapshot, when it now waits for an approval or an answer, when it was archived or deleted,
or when the snapshot is more than 24 hours old. T3's own setting to continue threads after a
server update may already have restarted a thread that was mid-turn. That thread still gets the
message, queued behind its current turn, because the setting does not restart watchers. A
message that T3 refuses three times stays in the file, and the service tries again when the
next provision ends or the VM boots.

A [T3 Code update without a reprovision](control-panel.md#updating-t3-code-without-a-reprovision)
works the same way. `bin/construct-t3-update.sh` records the busy threads with
`snapshot --reason t3-update` before it restarts T3, and their message says that T3 Code was
updated. Nothing reboots the VM after that run, so it schedules the resume with
`arm --no-reboot`, which ignores a pending `/var/run/reboot-required`.

A reinstall works the same way across the two VMs. When the export saves T3's event store, which
needs `INCLUDE_AUTH=true`, `export-config.sh` records the busy threads before it stops T3 and
puts the list into the backup as `t3-resume.json`. `restore-config.sh` adds the list to the new
VM's file. The project-commands phase that follows the restore schedules the resume, and the
host's reboot at the end of the reinstall releases it. If a thread's git worktree is gone, the
service recreates it from the thread's branch with `git worktree add`. When that fails, or the
project folder is missing, the service skips the thread and reports it. The message also says
that local changes that were not pushed before the reinstall are lost.

The helper uses T3's HTTP orchestration API on `127.0.0.1`. It mints its API session once with
`t3 auth session issue --label construct-t3-resume` and keeps it in
`/etc/construct/t3-resume-token`. T3 servers built on orchestration v2, which the nightly
channel ships since 0.0.46, no longer have that API. On them the record step prints a note and
threads are not resumed.

To inspect or start it by hand:

```bash
construct-t3-resume status              # threads waiting to be resumed
journalctl -u construct-t3-resume       # what the last resume did
construct-t3-resume resume --now        # resume now, even when held for the next boot
```

### Free-disk preflight

The first step of every (re)provision reports free space on each filesystem it writes to and
**stops** when one is essentially full (under 256 MiB free; under 2 GiB is a warning). This is
deliberate: a full disk is the most misleading failure this script has. On ext4 — the root file
system of VMs installed before Construct switched to XFS — 5% of every filesystem is reserved for uid 0, so root's writes keep succeeding while writes as any other user
fail — which surfaces as a scatter of unrelated-looking errors instead of "the disk is full".
The classic one:

```
==> Configuring global git identity
  root: Your Name <you@example.com>  credentials: store (plaintext)
error: failed to write new configuration file /home/agent/.gitconfig.lock
  could not set user.name for agent
```

Root's identity was written; the agent user's failed three lines later. That git message is
its wording for a failed `write(2)` (ENOSPC/EDQUOT), not for a permission or locking problem.
Free space on the VM (or grow its disk in Hyper-V and the partition inside it) and re-provision.
To provision anyway, run the provisioner over SSH with the escape hatch (the host script has no
switch for it, by design):

```bash
sudo env ALLOW_LOW_DISK=true bash /opt/construct/repo/bin/provision.sh
```

### Project runtimes (SDKs)

Selecting a profile pulls in its declared repos and `sdks`. When `INSTALL_SDKS=true`,
`bin/install-sdks.sh` installs the merged runtimes on the VM host: `node` (via NodeSource),
`python`, and `dotnet` (via Microsoft's `dotnet-install.sh`). Every requested Python minor
version is installed side by side: the distro's own `python3` (with venv and pip) from Ubuntu,
any other version (`python3.X` with `python3.X-venv`) from the deadsnakes PPA. `python3` stays
the distro's `/usr/bin/python3` for every shell; a requested version is `python3.X` there. Only
the requesting profile's `provisionCommands` get the newest version that profile requested as
`python3` and `python`. A request names a minor version (`"3.14"`, `"3"` is the distro's); patch
versions are not pinned. The `/usr/local/bin/python3` link earlier versions made is removed on
the next provision; a venv made through it (`home = /usr/local/bin` in its `pyvenv.cfg`) no
longer starts and has to be made again.

## AI tool setup (`bin/ui-setup.sh`)

Run the interactive setup workflow:

```bash
sudo /opt/construct/repo/bin/ui-setup.sh
```

It can generate a root SSH key for Codex App or other remote clients — it configures OpenSSH to
allow root login by public key only, authorizes the key, restarts SSH, and prints the private
key once so you can save it on the host. Run just that step directly with:

```bash
sudo /opt/construct/repo/bin/setup-root-ssh-key.sh
```

The workflow lets you pick tools, records `AI_TOOLS=`, and runs `bin/install-ai-tools.sh`.
Currently supported selections:

- `opencode`: installs OpenCode 2 (`@opencode/cli`) and autostarts `opencode serve --hostname
  0.0.0.0 --port 4096` as root via `opencode-serve.service`. OpenCode 2 protects the server with a
  password it makes at each start and writes to the journal
  (`journalctl -u opencode-serve | grep 'server password'`). See [opencode installs behind a
  company network](#opencode-installs-behind-a-company-network) if this step fails, and
  [Moving from OpenCode 1](#moving-from-opencode-1) for VMs that ran OpenCode 1.
- `claude-code`: installs the Claude Code CLI and prints the SSH connection target.
- `codex`: installs the Codex CLI, supports Codex App SSH remote connections, and can start the
  experimental Codex app-server on `0.0.0.0:4500` via `codex-app-server.service`. The official
  installer puts Codex in `~/.local/bin` and keeps every version it downloads under
  `~/.codex/packages/standalone/releases`, about 430 MB each. Construct links
  `/usr/local/bin/codex` to the `~/.local/bin` entry so services find it on their PATH, and each
  provision deletes the releases that are neither current nor used by a running process.
- `pi`: records the selection only; installer/runtime not implemented yet.

Selections are stored in `/etc/construct/config.env`:

```env
AI_TOOLS=opencode,claude-code
OPENCODE_HOST=0.0.0.0
OPENCODE_PORT=4096
CODEX_HOST=0.0.0.0
CODEX_PORT=4500
CODEX_TOKEN_FILE=/etc/construct/codex-app-server.token
VSCODE_SERVER=true
VSCODE_SERVE_WEB=true
VSCODE_SERVE_WEB_HOST=0.0.0.0
VSCODE_SERVE_WEB_PORT=8000
VSCODE_SERVE_WEB_TOKEN_FILE=/etc/construct/vscode-serve-web.token
VSCODE_TUNNEL=false
VSCODE_TUNNEL_NAME=
CLAUDE_PARTIAL_STREAMING=true
MIC_PASSTHROUGH=false
T3CODE_PATCHED=false
T3CODE_HTTPS=true
T3CODE_HTTPS_PORT=5178
T3CODE_PUBLIC_BASE_URL=https://agent-vm.mshome.net:5178
SMB_SHARE=true
SMB_USER=dev
SMB_SHARE_NAME=repo
SMB_PASSWORD=
CONSTRUCT_EXTERNAL_HOST=
CONSTRUCT_EXTERNAL_SSH_PORT=22
CONSTRUCT_SERVICE_URL=
CONSTRUCT_INSTANCE_NAME=
CONSTRUCT_IDLE_REPORT_INTERVAL_SEC=60
```

The last five are the guest half of the modular/remote work. On a local install they keep
their defaults and nothing about the VM's output or behaviour differs from before they
existed; a remote install has them filled in by provisioning. `config/config.env.example`
documents each one inline, and [`construct expose`](expose.md#configuration) covers the
`CONSTRUCT_EXPOSE_*` / `CONSTRUCT_SERVICE_*` keys that go with them.

### opencode installs behind a company network

OpenCode 2's official installer (`opencode.ai/v2/install`) downloads the `@opencode/cli`
build for the platform from the npm registry. Construct reads the latest version from the
registry first and pins it through the installer's `VERSION` environment variable, and a
reprovision runs the installer only when a newer release is out. A failed attempt is retried
three times with backoff.

If the official installer still fails, provisioning falls back to the **`@opencode/cli` npm
package** — the same release, which is usually reachable (or mirrored) where other downloads
are blocked. Only if that fails too does the step fail, and it then prints the HTTP status of
`opencode.ai` and `registry.npmjs.org` so you can tell "offline" from "proxy block" at a
glance. When an update fails, the installed version is kept.

Either layout is fine afterwards: `/usr/local/bin/opencode` is pointed at whichever binary was
installed (`~/.opencode/bin/opencode` or the npm package's), which is what `opencode-serve.service`
executes.

### Moving from OpenCode 1

A VM that ran OpenCode 1 moves to OpenCode 2 at its next update or reprovision. OpenCode 2
converts OpenCode 1's database in place, one way, when it first starts. Before the first
OpenCode 2 install, provisioning stops `opencode-serve` and copies each data folder once to
`~/.local/share/opencode-v1-copy`; that copy is the only way back. To go back, stop
`opencode-serve`, put the copy back as `~/.local/share/opencode` and install OpenCode 1
(`curl -fsSL https://opencode.ai/install | bash`). When the copy cannot be made (a full disk),
the VM stays on OpenCode 1 and the step fails. An OpenCode 1 session that T3 Code runs during
the copy can still write to the database. The copy is not removed by Construct; delete it once
you no longer need the way back.

### Bypass-mode defaults

When `claude-code` is selected, setup **automatically applies the sandbox bypass defaults**
for the user that runs it — no manual config:

- `~/.claude/settings.json` (CLI): `env.IS_SANDBOX="1"`,
  `permissions.defaultMode="bypassPermissions"`, `skipDangerousModePermissionPrompt=true`, and
  `attribution.commit=""` / `attribution.pr=""` (see attribution note below).
- `~/.vscode-server/data/Machine/settings.json` (VS Code extension, machine scope):
  `claudeCode.allowDangerouslySkipPermissions=true`,
  `claudeCode.initialPermissionMode="bypassPermissions"`.

Both are merged with `jq`, preserving existing settings, and re-applied on every run.

`~/.claude.json` also gets `projects["/root/repos"].hasTrustDialogAccepted=true` (the workspace
root), so `claude` started there skips the folder-trust question, whose preselected answer is
*No, exit*. It is written only while the flag is missing, because Claude Code rewrites that file
itself while it runs.

Bypass mode alone still asks before an `rm` or `rmdir` whose target Claude Code cannot resolve
statically (a glob after a `cd`, a command substitution, a path outside the working
directories). `CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS=1` lifts that prompt too. Claude
Code reads it only from the environment it starts with: `settings.json` cannot set it, and Claude
Code removes it from the environment of the processes it starts. Setup therefore sets it in:

- `t3code-serve.service` and `code-serve-web.service` (`Environment=`). Reprovisioning restarts
  `t3code-serve` once whenever its unit `Environment=` lines change so the running server picks
  them up immediately.
- `/etc/environment` for SSH logins (terminal `claude`, VS Code Remote-SSH). An existing entry is
  kept, so `CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS=0` there turns the prompt back on for
  those sessions.

Claude Code ignores the variable in a nested session (`claude` started from another agent's shell,
which carries `CLAUDE_CODE_CHILD_SESSION`).

`t3code-serve.service` also sets `T3CODE_SERVER_BROWSER_SANDBOX=0` and T3 setup installs the
shared libraries and fonts (`fontconfig`, `fonts-liberation`) needed by T3's server-side headless
browser (`chrome-headless-shell`). Remote T3 servers render preview tabs on the VM and stream them
to clients; Chrome refuses to initialize its sandbox as UID 0, so the unit opts out of Chrome's
inner sandbox on this disposable VM.

> Bypass mode runs agent tools without permission prompts. It's appropriate for a disposable,
> isolated sandbox VM (which `IS_SANDBOX=1` flags) and risky anywhere holding real credentials
> or data.

### No AI attribution

Provisioning turns off Claude Code's AI attribution so its commits and PRs read as authored
solely by you:

- Claude Code (`~/.claude/settings.json`): `attribution.commit=""` and `attribution.pr=""` — empty
  strings suppress the `Co-Authored-By: Claude …` commit trailer and the "Generated with Claude
  Code" PR footer. (`attribution` is the current key; the older `includeCoAuthoredBy` is deprecated.)
- Codex has no local setting for this anymore. Current releases ignore the
  `commit_attribution = ""` key that earlier provisions wrote to `~/.codex/config.toml` and
  warn about it on every start, so provisioning removes it. Codex now asks ChatGPT whether the
  signed-in account has commit attribution turned on. If it does, Codex adds
  `Co-authored-by: Codex <noreply@openai.com>` to commits and a "Generated with Codex" line to
  pull request bodies. With an API key login it adds neither.

### Source fetch environment (remote only)

`bin/fetch-construct-source.sh` is streamed independently of the checkout it replaces. It never
runs `provision.sh` itself or alters the configuration channels. Size/hash/ZIP failures leave
the previous tree intact, including overlay refusals. Overlays preserve existing file modes; new `.sh` files and paths under `bin/` get 0755, other new files 0644. Deleted files are removed and their empty parent directories pruned. A failed swap restores the previous tree. Exit 7 means restoration also failed:
auto mode repairs it through upload, and cache mode directs you to rerun with `-SourceMode upload`.

| Variable | Default | Purpose |
|---|---|---|
| `CONSTRUCT_SERVICE_URL` | required | HTTP(S) scheme and host/port, no path prefix. A path prefix is refused and auto mode uploads. |
| `CONSTRUCT_INSTANCE_NAME` | required | Service VM name in the fetch route. |
| `CONSTRUCT_SOURCE_COMMIT` | required | Full lowercase 40-hex commit. |
| `CONSTRUCT_SOURCE_SHA256` | required | Expected 64-hex SHA-256 from the ensure result, not download headers. |
| `CONSTRUCT_SOURCE_SIZE` | required | Expected ZIP byte length. |
| `CONSTRUCT_SEED_USER` | required | Existing account that owns the replacement tree and its parent. |
| `CONSTRUCT_VM_TOKEN_FILE` | `/etc/construct/vm-token` | Private token file; first provision uses a temporary stdin-delivered file. |
| `CONSTRUCT_SERVICE_CA_B64` | empty | Optional PEM in base64, written to a private temporary CA file. |
| `CONSTRUCT_SERVICE_CA_FILE` | `/etc/construct/service-ca.pem` when present | CA path, used when no base64 CA is supplied. |
| `CONSTRUCT_SOURCE_MAX_BYTES` | `268435456` | Maximum ZIP size. |
| `CONSTRUCT_SOURCE_TIMEOUT_SEC` | `600` | Curl timeout per attempt; one retry after 3 seconds on transport failure or HTTP 409. |
| `REPO_DIR` | `/opt/construct/repo` | Destination; staged beside it for same-filesystem renames. |

See [remote reprovisioning](remote-host.md#reprovision-without-uploading-the-checkout) for source
equivalence, configuration delivery and administrator cleanup.
