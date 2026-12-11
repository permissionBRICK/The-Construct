# `construct expose` — self-serve port forwards from the VM

`construct expose <port>` is how an agent (or a person) on the VM answers the question
*"what URL does the user open?"*. It asks for a forward, waits until the forward is live,
and prints one link.

```console
# on the VM
$ npm run dev            # listening on 0.0.0.0:5173
$ construct expose 5173 --label "vite dev"
http://localhost:5173/
```

The link is the thing to hand to the user. Everything below is the contract behind it.

Forwards are VM state and do not survive a reinstall. A forward a project always needs is
declared in its profile's `forwards`, which provisioning requests again on every run; see
[Project profiles § Port forwards](projects.md#port-forwards).

On a Proxmox VM in **direct** network mode, `construct expose 3000 --to host` returns
`http://<vm-address>:3000/` immediately. It allocates no relay port, creates no listener,
and saves no forward to list or close. The service responds with `kind: "direct"` and
audits the request. The app must listen on the VM's LAN interface. Direct LAN access
itself has no Construct audit and does not depend on host-forward permissions.
`--to client` keeps its SSH tunnel behavior. Switching modes on a full stop/start removes
old forwards, so request them again. See [Proxmox networking](proxmox-host.md#5-relayed-or-direct).

- [The two targets](#the-two-targets)
- [Command reference](#command-reference)
- [Exit codes](#exit-codes)
- [Configuration](#configuration)
- [Local mode: the guest forward spool](#local-mode-the-guest-forward-spool)
- [Remote mode: the host service API](#remote-mode-the-host-service-api)
- [The extension side](#the-extension-side)
- [The VM token](#the-vm-token)
- [Activity heartbeat](#activity-heartbeat)
- [Token usage reports](#token-usage-reports)

## The two targets

Plan §4.6 defines two separately configurable forward targets. They answer different
questions, and only one of them is meant to be routine.

| | `--to client` (default) | `--to host` |
|---|---|---|
| Where the port opens | on the **user's PC**, through an `ssh -L` tunnel the extension opens to this VM | on the **VM host's LAN address** |
| Who sees it | only that machine | anything that can reach the host |
| Needs | VS Code with the Construct extension connected | nothing (survives the user's PC being off) |
| Typical link | `http://localhost:5173/` | `http://buildbox.example.local:31234/` |
| Use it for | dev servers, previews, notebooks — everything an agent starts for the user | webhooks, a teammate, another machine |

`--to client` is the default on purpose: it exposes nothing to the LAN, works the same in
local and remote mode, and is what "show this to the user" actually means. `--to host` is
opt-in, and on a remote install the admin can disable it per user — the service then answers
`403` and the CLI says so (exit code 7).

The agent-facing system prompt (`config/systemprompt.md`) deliberately mentions **only**
`construct expose <port>` and points at `--help` for the rest. Host forwarding is documented
here and in `--help`, so agents do not reach for LAN exposure by habit.

A third kind, **HTTPS forwards** (`--https`), publishes a port with the host's own trusted
certificate. It is a host forward whose TLS the host terminates, needs a certificate on the host
and a per-user permission, and appears in `--help` only when this VM can really use it. Each one is
served under its own name, `<vm>-<name>` (`--name`, default the port), and `--main` puts one under
the VM's own name. See [https-forwards.md](https-forwards.md).

The CLI's own legacy output is left alone for the same zero-change reason the rest of this
batch is: `construct help` (which `construct notify --help` also prints) and the diagnostics
for the existing verbs are byte-identical to what they were before this verb existed, and a
test diffs them against the previous commit. The verb documents itself through
`construct expose --help`, this file, and the system-prompt paragraph.

## Command reference

```
construct expose <port> [--label <text>] [--purpose <text>] [--source <path>]
                        [--to client|host] [--wait <sec>] [--reuse]
construct expose --list
construct expose --close <id|port>
construct expose --help
```

| Form | What happens |
|---|---|
| `construct expose 3000` | Requests a client forward for VM port 3000, waits (default 30 s) until it is open, prints the link. |
| `construct expose 3000 --label "api"` | Same, with a label that shows up in `--list` and in the extension's UI. |
| `construct expose 3000 --purpose "API for the chart page" --source /root/repos/charts` | Same, with a **note**: what the forward is for and where the service behind it lives. `--list` shows both under the forward's row. Without `--source` the git repository the command runs in is taken; outside one, no source is recorded. |
| `construct expose 3000 --to host` | Requests a host forward. Local mode prints the VM's own externally reachable URL (NAT already reaches it); remote mode asks the service to publish a port and prints the URL it returns. |
| `construct expose 3000 --reuse` | **Get-or-create**: reuses this VM's existing forward for the same port *and* target instead of allocating a second one, and prints its link. |
| `construct expose --list` | Lists this VM's forwards with id, port, target, status, label and URL, and under a forward with a note its `purpose:` and `source:` lines. |
| `construct expose --close 3000` | Closes the forward for VM port 3000. An id works too; a port that has several forwards is ambiguous and is rejected. |

Notes:

- The port must be 1–65535. It is the port **inside the VM** — bind your server to
  `0.0.0.0` (or at least to `127.0.0.1`, which the SSH tunnel can still reach) before
  exposing it.
- A client forward that never gets picked up (no VS Code attached) is **not** an error that
  throws the request away: the request stays queued in the spool and opens as soon as a
  client connects. The CLI says so and exits 6 so a script can tell the difference.
- Local `--to host` forwards are stateless — the VM is already reachable at that address, so
  there is nothing to allocate, nothing to close and nothing for `--list` to show.
- **The forward limit.** A VM has at most 100 forwards unless the host sets
  `Constructd:MaxForwardsPerVm` to another number (0 = uncapped). At the limit the service
  answers `403` with code `forward-limit`, and the CLI exits 7 and passes on how to make room:
  list the forwards, read each one's purpose and source, close the ones that are no longer
  needed. That is what the note is for; forwards made without one (by older clients too) keep
  working and are listed as before.
- **`--reuse` (get-or-create)** exists because the service has no upsert and provisioning
  runs again on every reprovision: `bin/provision.sh` asks for one host forward per enabled
  web service (plan §4.12), and without `--reuse` each run would leave another public port
  behind for the same VM port. It matches on **`vmPort` *and* `target`** — a client forward
  for port 3000 is not a host forward for port 3000 — and it looks the list up *before*
  creating anything. In local mode the guest spool is the record, so a request for the same
  port that no client has picked up yet is reused rather than doubled. Without the flag
  nothing is looked up: an agent that deliberately asks for the same port twice still gets
  two forwards.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Success — the forward is open (or the list/close completed). |
| 1 | Usage or local error: bad port, unknown option, unknown id, spool not writable. |
| 6 | No Construct client is attached. The request stays queued and opens later. |
| 7 | The host service refused the request (e.g. host forwards disabled for this user, or the per-VM forward limit is reached: code `forward-limit`). |
| 8 | The host service could not be reached, or answered something unusable. |

## Configuration

All keys live in `/etc/construct/config.env` (three-level precedence: explicit environment
value > saved value in `config.env` > built-in default; an empty explicit value keeps the
saved one). Every default below is "today's behavior", so an existing local install needs no
config change at all.

| Key | Default | Meaning |
|---|---|---|
| `CONSTRUCT_SERVICE_URL` | *(empty)* | Base URL of the `constructd` host service, e.g. `https://buildbox.example.local:7462`. **Empty means local mode**: no service exists, forwards go through the guest spool. |
| `CONSTRUCT_INSTANCE_NAME` | lowercased `hostname` | This VM's instance name on the service, i.e. the `{name}` in `/api/v1/vms/{name}/…`. |
| `CONSTRUCT_EXPOSE_DEFAULT_TARGET` | `client` | Target used when `--to` is not given. |
| `CONSTRUCT_EXPOSE_WAIT_SEC` | `30` | How long `expose` waits for a client forward to come up before reporting it as queued. |
| `CONSTRUCT_SERVICE_CA_FILE` | *(empty)* | Path to a PEM certificate used to verify the service (`curl --cacert`). Set this when the service uses the self-signed certificate generated at install time. Empty = the system trust store. |
| `CONSTRUCT_SERVICE_AUTH_SCHEME` | `VmToken` | `Authorization` scheme for the VM token. `constructd` registers the VM-scoped token under the `VmToken` scheme; set `Bearer` only for a service that expects it there. |
| `CONSTRUCT_EXTERNAL_HOST` | *(empty → `$(hostname).mshome.net`)* | Reused from B2: the address a local `--to host` URL is built from. |
| `CONSTRUCT_IDLE_REPORT_INTERVAL_SEC` | `60` | Heartbeat period for the activity reporter (see below). Must be 5–3600 seconds; anything else (notably `0`, which systemd reads as a *disabled* timer) falls back to 60 in both `provision.sh` and the reporter. |

Two paths are overridable from the environment for testing and unusual layouts:
`CONSTRUCT_FORWARDS_DIR` (default `/etc/construct/forwards`) and `CONSTRUCT_VM_TOKEN_FILE`
(default `/etc/construct/vm-token`).

## Local mode: the guest forward spool

With no `CONSTRUCT_SERVICE_URL` there is no service to talk to — the VM runs on the user's
own Hyper-V. The CLI therefore writes its request into a spool directory that the VS Code
extension watches over an SSH connection of its own, the same proven pattern as the
notification spool (`construct notify` → `extension/src/notify.js`).

**This spool is a wire protocol** (plan §4.8 rule 4): the extension's client-forwarder module
is the other end of it, and changing a shape here is a versioned decision, not an
implementation detail. Every document carries `"v": 1`.

### Directories and permissions

```
/etc/construct/forwards/            0755 root:root
├── requests/                       0755 root:root   written by the CLI
├── acks/                           0755 root:root   written by the extension
└── close/                          0755 root:root   written by the CLI
```

Root-owned and **not** world-writable, unlike `/run/construct/notify` (1777). The reasoning:
a forward request is an instruction to open a port on the user's PC, so the set of principals
that may write one is deliberately narrower than "anything that can raise a toast". On this
VM agents run as root, and the extension reads and writes the spool over SSH as root, so
root-only is both sufficient and simple. A non-root caller gets a clear error naming the
directory. If a future setup needs a non-root agent user, the intended change is a dedicated
group with `0775`/`setgid` on the three directories — not `1777`.

The directories are created by `provision.sh` (silently, on every provision) and re-created
on demand by the CLI if they are missing, so a VM provisioned before this feature existed
still works.

The spool lives in `/etc/construct` rather than `/run` on purpose: unlike a notification, a
forward request should survive a VM reboot — the dev server is usually restarted too, and the
extension re-opens the tunnel for anything still queued.

### Request — `requests/<id>.json`, written by the CLI

```json
{"v":1,"id":"1756742400-a3f1","vmPort":5173,"label":"vite dev","target":"client","createdAt":"2026-09-01T09:20:00Z"}
```

- `id` — `<unix-seconds>-<4 hex>`, unique per request, filename-safe, and the handle used by
  `--close` and `--list`.
- `label` — free text, control characters stripped, capped at 100 characters. May be empty.
- `purpose`, `source` — optional, the forward's note (`--purpose`, `--source`), one line each,
  capped at 200 and 400 characters. Absent when not given; a reader that does not know them
  ignores them.
- `target` — always `client`; host targets are not spooled in local mode.
- Written to `requests/.tmp.<pid>.<rand>` and published with `mv`, so a watcher never reads a
  half-written file (same guarantee as the notification spool).

### Ack — `acks/<id>.json`, written by the extension

```json
{"v":1,"id":"1756742400-a3f1","status":"open","localPort":5173,"hostLabel":"alice-pc","message":""}
```

- `status` — `open` when the port is listening on the user's PC, `error` when it could not be
  opened.
- `localPort` — the port that was actually opened there. It is usually the same number as
  `vmPort`, but the extension may pick another one if that port is busy, which is exactly why
  the CLI waits for the ack instead of guessing the link.
- `hostLabel` — optional. When present the CLI prints `http://<hostLabel>:<localPort>/`
  instead of `http://localhost:<localPort>/` (useful when the user's PC has a name other
  machines use). Omit it for a loopback-only tunnel. Its exact form is
  [the host-label rule](#the-host-label-rule) below.
- `message` — optional; shown to the user when `status` is `error`.

#### The host-label rule

`hostLabel` is **one host name or one bare IP literal**, and an IPv6 literal travels
**without brackets** — `fe80::1`, never `[fe80::1]`. The brackets belong to the URL, not to
the value, and they are added **exactly once**, by whoever builds the link.

That is the whole rule, and it has three implementations that must agree address for
address: `sanitizeHostLabel`/`urlHostFor` in `extension/src/forwarder.js` (which normalizes
what it advertises, so the wire only ever carries the canonical form), `wire_host_label`/
`url_host` in `bin/construct-expose.sh`, and `ForwardHost` in
`service/src/Constructd.Core/Domain/ForwardHost.cs`. Before it existed the two modes
disagreed: the CLI bracketed anything containing a colon, so an accepted `[fe80::1]` printed
`http://[[fe80::1]]:5173/`, while the service interpolated the label as it stood and printed
`http://fe80::1:5173/` for the bare one — no IPv6 spelling worked in both.

- A **bracketed** literal is accepted from the setting and from an older client's ack, and
  is unwrapped to the bare form. It is never stored or sent bracketed.
- The literal is **parsed**, not pattern-matched — by `net.isIP`, `IPAddress.TryParse` and
  `is_ipv6_literal` respectively: `::::`, `1::2::3`, `1:2:3:4:5:6:7:8:9`, `1:::`, `1:2`,
  `12345::1` and `1:2:3:4:5:6:7` all pass a plausible character class and none of them is an
  address. An embedded IPv4 address is the literal's **final 32 bits**, so `::1.2.3.4` and
  `1:2:3:4:5:6:1.2.3.4` are addresses while `192.0.2.1::`, `1:192.0.2.1::` and
  `1.2.3.4::1:2` are not. One shared accept/reject fixture matrix runs through all three implementations
  (`extension/test/forwarder.test.js`, `test/construct-expose.test.sh`,
  `Constructd.Tests/Core/ForwardHostTests.cs`), because "agree address for address" is only
  true while something checks it.
- A **zone id** (`fe80::1%eth0`) is **refused**, not percent-encoded. A URL would need it as
  `%25`, and a zone is meaningful only on the machine that owns that interface — the
  opposite of what a label advertising this PC to *other* machines is for.
- A label that is neither a host name nor a literal is **dropped**, and the link falls back
  to `http://localhost:<localPort>/` — a link that opens beats a link that cannot be parsed.

`CONSTRUCT_EXTERNAL_HOST` (the local `--to host` address) is formatted by the same
`url_host`, so a bare or bracketed IPv6 value there yields one bracket pair too; it is an
admin-set local value, so it is formatted rather than filtered.

The extension should write the ack atomically as well (temp file + rename) and should
overwrite an existing ack for the same id when the tunnel is re-established.

### Close — `close/<id>.json`, written by the CLI

```json
{"v":1,"id":"1756742400-a3f1","closedAt":"2026-09-01T10:05:00Z"}
```

`construct expose --close` writes this file and removes `requests/<id>.json` and
`acks/<id>.json` itself, so `--list` is immediately correct even with no client attached. The
extension tears the tunnel down when it sees the close document and then removes it.

### Lifecycle summary

```
CLI                         spool                        extension
 expose 5173  ──────────►  requests/<id>.json  ──────►  opens localhost:<port>
             ◄──────────   acks/<id>.json      ◄──────  writes ack
 prints the link
 --close     ──────────►   close/<id>.json     ──────►  closes the tunnel, removes it
             (removes request + ack)
```

## Remote mode: the host service API

When `CONSTRUCT_SERVICE_URL` is set, the VM is hosted by `constructd` (see
`service/README.md`) and the spool is not used: the service owns forward state, which is what
makes forwards survive the user's PC being off. The CLI talks to three routes, always with
the VM token:

| Step | Call |
|---|---|
| create | `POST {url}/api/v1/vms/{instance}/forwards` with `{"vmPort":5173,"label":"vite dev","target":"client"}` and optionally `"purpose"` (at most 200 characters) and `"source"` (at most 400) → `201 {id, vmPort, publicPort, target, label, created, url}`, plus `purpose` and `source` when the forward has them |
| get-or-create (`--reuse`) | `GET …/forwards` first; the first entry with the same `vmPort` **and** `target` is used as-is and nothing is created |
| wait / list | `GET {url}/api/v1/vms/{instance}/forwards` → the array of the same objects |
| close | `DELETE {url}/api/v1/vms/{instance}/forwards/{id}` → `204` |

- **Host target**: the service materializes a LAN port and answers with `url` — the CLI
  prints it and exits. That `url`'s host is the VM's own **`publicHost`** when the service
  runs a `Constructd:PublicHostPattern` (`docs/remote-host.md`, *Per-VM public host names*),
  and the service's `PublicHost` otherwise. The CLI does not compute it: `url` is a field,
  not a format. `bin/provision.sh` uses exactly this — with `--reuse` — to publish a
  service-managed VM's OpenCode and T3 ports; see `docs/remote-host.md`.
- **Client target**: the service records the forward and relays it to the owner's extension,
  which opens the port on the user's PC. The CLI polls the list until the entry for its id
  reports a link, then prints it. The entry is read leniently: a `url`, or a
  `localPort` (plus optional `hostLabel`) as in the spool ack, or a `status` of `error` with
  a `message`. Anything else is "not open yet".
- **403** → exit 7 with the service's own explanation (host forwards disabled for the owner,
  or the per-VM forward limit reached, code `forward-limit`, with how to make room). **Transport failure, 401, 5xx, a 2xx whose body is not
  the promised JSON shape** → exit 8. This holds *while polling* too: a failed or unreadable
  list ends the command with 7/8, never with the "queued" answer (exit 6) — the request may
  well be open, and telling an agent to keep waiting would be a lie. Only a list that
  genuinely does not carry the forward yet keeps the wait running.

All calls use `curl --fail-with-body --silent --show-error` over TLS. `curl` is invoked with
`-H @<file>`: the `Authorization` header is written to a `0600` file in a private temp
directory, never passed as an argument, so the token never appears in `ps`, in a shell
history or in an error message. `CONSTRUCT_SERVICE_CA_FILE`, when set, is passed as
`--cacert`.

## Token usage reports

Service-managed guests also run `construct-usage-report.timer`. It posts
`{generatedAt, days:[{day, tool, inputTokens, outputTokens, cacheCreateTokens,
cacheReadTokens, totalTokens, costUsd, models}]}` to
`POST /api/v1/vms/{instance}/usage` every 15 minutes. `day` is `YYYY-MM-DD`, or
`YYYY-MM` for monthly backfill; each model has `totalTokens` and `costUsd`.
The route accepts up to 200 rows and 64 models per row and overwrites repeated
VM-incarnation/tool/date keys. Negative counts or costs, unknown tools and invalid
calendar dates are rejected. The host records receipt time for freshness.

The report also lists the VM's coding agents, `agents: [{tool, version}]` for each of
`claude`, `codex`, `opencode` and `t3` installed (the first semver of its `--version`).
A guest with no usage rows but agents posts `days: []`. The host keeps the last list per
VM and shows it with the newest release at `GET /api/v1/vms/{instance}/agents`.

The matching VM token can write usage as well as its activity heartbeat. It cannot
read host usage, read another VM's usage, or post for another VM. Owners and admins
can read usage with their user credential. Deletion revokes the VM token and fences
intake. Reporting reads configuration through the heartbeat's narrow key lookup and
passes authorization through a private header file, never a command-line argument.
Response bodies and curl diagnostics are not written to the journal.

See [Host usage](control-panel.md#host-usage) for the timer settings, backfill rule
and panel views. Local guests without `CONSTRUCT_SERVICE_URL` install no usage timer.

## The extension side

Everything above is the contract; the other end of it is the VS Code extension's
**client-forwarder module**, `extension/src/forwarder.js`. Its design — the module
contract, the spool ownership claim, the local port policy, the remote poll and the tunnel
supervision — is documented in
[`extension/ARCHITECTURE.md` §Forwards](../extension/ARCHITECTURE.md#forwards-construct-expose),
and is not restated here.

What matters from the guest's side is only this:

- **Which window answers.** Several VS Code windows can be attached to one VM, and exactly
  one of them serves the spool. Ownership is recorded in `/etc/construct/forwards/.owner`
  (`<windowId> <unix-seconds>`, re-claimable once it is 90 s stale) and the claim
  transaction is serialised by a `mkdir` mutex at `/etc/construct/forwards/.owner.lock`,
  which is what makes it genuinely exclusive. The other windows show the same list
  read-only and cannot close anything. Nothing in the spool contract depends on which
  window won — the port opens on the same PC either way.
- **Two dot-files in the spool are the extension's**: `.owner` and `.owner.lock`. They are
  not documents, and `--list` already ignores anything that is not `<id>.json`.
- **`v: 1` and `id` are enforced, not just written.** The extension refuses any request,
  ack or close document that does not carry `"v": 1` *and* an `id` equal to its file name —
  the three shapes above all define both, and the temp-file+`mv` publish exists so a reader
  never sees a partial one. A future version of this spool therefore needs a matching
  extension, which is the point of the field.
- **Turning `construct.forwards.hostLabel` on or off restarts the live tunnels** (same
  local port), because it changes which address they listen on. Changing one name to
  another only rewrites the acks.
- **`localPort` really can differ from `vmPort`.** The extension prefers the number you
  asked for and falls back to this instance's own sixteen-port slice when it is already
  taken on the user's PC: `18800`–`18815` for the default VM, and one of the 31 slices
  above it (inside `18800`–`19311`, chosen deterministically from the instance name) for
  any other — so two VMs cannot hand out each other's numbers. That is exactly why
  `expose` waits for the ack instead of printing `vmPort`.
- **When nothing is listening.** No VS Code attached means no ack, which is exit code 6 and
  a request that stays queued — not an error. The extension re-opens everything still
  queued as soon as a window connects, which is why the spool lives under `/etc`.
- **Errors recover without recreating requests.** Failed tunnel starts and reconnects
  retry with delays capped at 60 seconds. A saved error does not prevent a new VS Code
  window from reopening the forward. If no local port is available, selection is retried
  once per minute. An explicit close still removes the request.
- **A forward lives as long as VS Code does.** Closing the window kills the tunnels and
  releases the claim. The request stays in the spool, so the next window re-opens it — on
  the same port if it can, so an already-printed link keeps working.
- **`--to client` needs no configuration.** By default the forward listens on the user's
  PC **loopback only** and the ack carries no `hostLabel`, so the CLI prints
  `http://localhost:<port>/`. Setting `construct.forwards.hostLabel` both puts that name in
  the ack *and* makes the forward listen on all of that PC's interfaces — otherwise the
  link it advertises would be one only that PC could open. The value follows
  [the host-label rule](#the-host-label-rule): a name, or a bare IPv6 literal (a bracketed
  one is accepted and unwrapped), and a value that is neither is ignored.
  `construct.forwards.enabled` can switch the whole thing off, in which case requests
  simply stay queued (exit code 6), which is the same answer as "no VS Code attached".
- **A guest that cannot be asked is asked again.** Before it serves a VM the extension makes
  one cheap check for the spool directories. A VM that answers "no spool" is a guest
  provisioned before this feature existed and is not re-asked until the next connection; a
  check that *failed* (the connection dropped, sshd was not up yet) established nothing, so
  the window lets that session go and retries on the next 30 s reading that reaches the VM.
  A queued request therefore never waits on a one-off failure.

## The VM token

`/etc/construct/vm-token` — mode `0600`, owned by root, one line, no trailing newline
required. It is the per-VM scoped credential from plan §2/§4.6: it authorizes **only** that
one VM's forward management, activity heartbeat and token-usage intake, but not `/whoami`, not
another VM's forwards, not any user-level route.

It is written by `provision.sh` when the host passes `CONSTRUCT_VM_TOKEN_B64` (base64, to
survive the SSH/PowerShell layers intact, like `GIT_USER_NAME_B64`). The token is never
echoed, never logged, never written to `config.env` and never placed on a command line; the
provisioning step reports only that a token was installed.

**Rotation is explicit.** An owner/Admin user can call `POST /vms/{name}/token` (default
kind `primary`) or use `Provision-AgentVM.ps1 -RotateVmToken`; the old hash is invalidated
immediately and the new plaintext travels once through the existing SSH-stdin provisioning
channel. Ordinary reprovisioning does not rotate. Existing primaries migrated from an older
service keep a `legacy` token until upgraded: it still authorizes this VM's existing
heartbeat, usage intake and self-forward routes, but no child delegation. A VM whose token file is missing
or unreadable in remote mode gets a clear error from `expose` (exit 8) and a logged warning
from the heartbeat—never a stack trace and never the token itself.

## Activity heartbeat

`bin/construct-idle-report.sh`, run by the `construct-idle-report.timer` systemd timer every
`CONSTRUCT_IDLE_REPORT_INTERVAL_SEC` seconds (default 60), answers plan §4.7's second idle
signal: **an agent running a long unattended job must keep the VM alive even with zero
connections**.

The timer is installed and enabled by `provision.sh` **only when `CONSTRUCT_SERVICE_URL` is
non-empty**. A local install gets no new unit — there is no service to report to, and idle
policy is not enforced locally (plan §4.7).

Each run evaluates four probes and posts the result to
`POST {url}/api/v1/vms/{instance}/activity` with the VM token:

```json
{"busy":true,"reasons":["ssh-session","agent-log:claude","t3-thread-running"]}
```

| Reason | Probe |
|---|---|
| `ssh-session` | An established TCP connection to port 22 (`ss -tn state established '( sport = :22 )'`), or a login in `who` when `ss` is missing **or fails**. A probe that cannot answer falls through to the next source; it never counts as "nobody is connected". The device agent's notification watch is not counted: it holds an SSH connection of its own (no multiplexing, no forwards), records it in `/run/construct/watch-sessions/notify-<pid>`, and the report skips the connection with both of those ends while the watch runs. A watch that cannot write there (a non-root SSH user) still counts. |
| `agent-log:<claude\|codex\|opencode>` | An agent transcript written within the last interval + 30 s: Claude Code session files under `~/.claude/projects/**/*.jsonl`, Codex rollouts under `~/.codex/sessions/**/rollout-*.jsonl`, or the OpenCode database (`~/.local/share/opencode/opencode.db` and its `-wal`). Every home directory is checked (`/root` and `/home/*`; override with `CONSTRUCT_IDLE_AGENT_HOMES`). Agents append to their transcript on every model turn and tool call, so a working agent keeps its file fresh while an idle one, or a resident server process, does not. |
| `t3-thread-running` | The T3 Code database (`~/.t3/userdata/statev2.sqlite`, or `state.sqlite` before T3 Code 0.1.0) has a thread with a run that is starting, running or waiting on its background work, is not deleted, and is not waiting on the user (no pending question, approval or secret request). A thread blocked on the user is *not* busy — nobody is going to answer it while the VM sits unattended. |
| `provisioning` | `/run/construct/provisioning` exists **and** the PID it contains is still alive. `provision.sh` writes the marker at the start of a run and removes it at the end; the PID check is what keeps a run killed mid-flight (dropped SSH, reboot) from pinning the VM as busy forever. |

When no probe finds work, the reporter sends `busy: false`. In that case the reasons array
can carry `ssh-watch:<peer-ip>:<port> <guest-ip>:<port>` for each live notification watch.
The host ignores a matching SSH relay socket only while the report is fresh. Other SSH sessions,
application forwards and HTTPS connections still count for idle and memory pressure decisions.

`busy` is `true` when any activity probe fired. The heartbeat is deliberately generous — a false
`busy` costs some host RAM until the next tick, a false idle kills someone's unattended job.
The reporter deliberately does **not** look at CPU usage or terminal output: resident
servers (a language server, a dev server, a T3 Code daemon) burn CPU and print forever, and
counted that way a VM never goes idle. What an agent *writes* is the signal — a transcript
that stops growing means the agent has stopped. An explicit `busy: false` buys the guest
no grace window in the service — only silence does — so guessing `false` there could hand a
VM to the idle scheduler while an agent is mid-job.

Failures are never fatal: no service URL configured means the script exits 0 without doing
anything (that is the local default path), and a failed POST is logged to the journal and
retried by the next tick. The token is passed to `curl` through the same `0600` header file
as `expose`.

Environment overrides (used by `test/idle-report.test.sh`, and available for debugging):
`CONSTRUCT_IDLE_PROC_DIR`, `CONSTRUCT_IDLE_SS`, `CONSTRUCT_IDLE_WHO`, `CONSTRUCT_IDLE_CURL`,
`CONSTRUCT_IDLE_AGENT_HOMES`, `CONSTRUCT_PROVISION_MARKER`, `CONSTRUCT_IDLE_SSH_PORT`,
`CONSTRUCT_IDLE_DRY_RUN` (print the JSON instead of posting it).

## Related

- [`construct vm`](child-vms.md) manages temporary child VMs from a service-managed
  primary. Its `forward` command targets a child explicitly; `construct expose` keeps
  targeting the current primary and its existing flat forward contract is unchanged.
- `docs/plans/modular-remote-architecture.md` §4.6 (forwards), §4.7 (idle), §4.8 (module rules)
- `extension/ARCHITECTURE.md` §Forwards — the extension half of this contract
- [`docs/control-panel.md` § Forwards](control-panel.md#forwards-construct-expose) — what
  the user sees: the Forwards card, the `construct.forwards.*` settings, and which window
  serves the spool
- `service/README.md` — the host service's API and authentication, including the ack relay
- [`docs/remote-host.md`](remote-host.md) — the host service this VM talks to in remote mode
- `docs/remote-access.md` — how the VM is reached in the first place

## Child destinations on remote hosts

`construct expose` keeps its primary/self-forward protocol. A general-purpose child
has no Construct token and cannot request exposure itself. An authorized user or
primary requests `POST /api/v1/vms/CHILD/forwards` with `vmPort`, optional
`connectPort`, `target: "client"` and optional `via` (the requester's primary).
The response's `destination` names the child separately from the requester and
SSH carrier. Shared callers use their own primary, never the owner's SSH credentials.

The owning extension polls `/vms/PRIMARY/forwards?via=PRIMARY`, tunnels to
`destination.connectAddress:connectPort`, and acknowledges using the **child's**
forward route. Only the human owner of `destination.via` or an admin may ack.
An unknown address is recorded with `status: "error"` and
`message: "guest address unknown yet"`. Address changes/conflicts invalidate the
ack with `message: "guest address changed"`; a usable address clears the ack for
fresh establishment. Revoked sharing removes shared-requester rows so the extension
closes their tunnels on its next poll.

Hyper-V child addresses are guest-reported and **unverified**. Child host exposure
is refused even if the host and owner's host-forward switches allow it, because no
IP allocation authority is installed. Direct reporting is conditional on guest
integration services. The service reports `isolation: "none"`; intended network
rules do not filter packets. See [child networking](remote-host.md#child-networking).
