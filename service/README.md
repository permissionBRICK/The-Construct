# `constructd` — the Construct host service

The .NET service that runs on a remote Hyper-V host so several users can create and manage their own
VMs on it from the VS Code extension and the PowerShell scripts
(`docs/plans/modular-remote-architecture.md` §4.4, §4.6, §4.7).

**Status: complete (batches B6 + B6b).** The API surface, the domain model, the idle-policy engine and
the durable SQLite stores landed with the contract-first scaffold (B6); the Windows platform — the
Hyper-V driver, the native ISO build, the `netsh` port forwards — plus the admin CLI and the host
installer landed with B6b, without changing an endpoint, a policy or a job.

Everything Windows-specific still sits behind the same interfaces, and every child process goes
through one `IProcessRunner`. That is what lets the whole thing be developed and tested on Linux: the
tests assert the exact `powershell.exe`, `wsl.exe` and `netsh.exe` **argument vectors** against a
recording runner, so the command lines this service issues are pinned by tests rather than by a field
visit.

## Layout

```
service/
  Constructd.sln
  src/Constructd.Core/      domain records, interfaces, pure logic; zero package references
    Domain/                 User, ApiToken, Vm, PortForward (+ ForwardAck), IdlePolicy,
                            ActivityReport, Job, AuditEntry, VmDescriptor, Endpoint
    Abstractions/           IHypervisorDriver, IIsoBuilder, IJobEngine, IJobStore,
                            IPortForwardManager, IForwardStore, IIdlePolicyEngine, IUserStore,
                            ITokenService, IVmRepository, IAuditLog, IClock,
                            IProcessRunner, ITcpTableReader, IHostPowerGuard
    Logic/                  PortAllocator, TokenHasher, VmNameValidator, Ownership,
                            IdleEvaluator, IdlePolicyRules, TcpConnectionCounter, HostPowerPlanner
    Services/               IdlePolicyEngine, InProcessJobEngine, HostPowerCoordinator +
                            HostPowerGuardBase/NullHostPowerGuard — platform-agnostic, so these are
                            the real implementations in every mode
    Configuration/          ConstructdOptions and friends
  src/Constructd.Sqlite/    durable stores: hand-written SQL over Microsoft.Data.Sqlite, no ORM
  src/Constructd.Windows/   the Windows platform; every call goes through IProcessRunner
    Process/                ProcessRunner — argv arrays, no shell, ever
    HyperV/                 HyperVDriver + the PowerShell it composes (drivers/Load-ConstructDriver.ps1)
    Iso/                    the build strategies (native, WSL, catalog), the ISO catalog,
                            the WSL path mapping, the source-ISO cache
    Forwards/               NetshPortForwardManager, the portproxy parser, the TCP-table P/Invoke
    Power/                  WindowsHostPowerGuard — the PowerCreateRequest/PowerSetRequest P/Invoke
    Internal/               ArgumentGuard + PowerShellLiteral — nothing reaches a child unvalidated
  src/Constructd.Api/       ASP.NET Core minimal API host
    Program.cs              composition root, TLS, Windows-service hook, `admin` CLI entry
    Admin/                  the admin CLI (`constructd admin …`) and its own tiny host
    Auth/                   schemes (Bearer, VmToken, Negotiate seam, test identity), policies
    Endpoints/              one file per area of the API
    Jobs/                   the VM create/remove workflows the job engine runs
    Hosting/                idle/power scheduler and periodic host forward reconciliation
    Infrastructure/         JSON contract, problem details, centralized auditing
    Contracts/              request/response DTOs — the wire contract
  src/Constructd.Fakes/     in-memory implementation of every interface
  src/Construct.Keys/       identity and keys (plan 8): device and host key pairs, U and the keys
                            wrapped under it, pairing grants, the recovery code, request proofs
  src/Constructd.Store/     the record store (encrypted records, revisions, feed; plan 9.2) and its
                            directory (devices, pairing, recovery; plan 8), mounted under
                            /api/v1/store and runnable alone
  src/Constructd.Store.Host/ the stand-alone store host and its Dockerfile (plan 5.4)
  src/Constructd.Sync/      the participant side: sealing with D, the profile merge (plan 9.6),
                            the engine's replica and outbox, devices and granted keys (plan 8.7)
  host/                     Install-ConstructHost.ps1 / Uninstall-ConstructHost.ps1 (PS 5.1)
  tests/Constructd.Tests/   xunit: Core unit tests, SQLite persistence tests, API integration tests,
                            Windows platform tests (command lines, parsers, reconciliation)
  tests/Constructd.Tests/Network/network-script.test.ps1  guest-network snapshot contract (also Windows PS 5.1 CI)
  tests/host-installer.test.ps1   pwsh: installer parser, parameter contract, powercfg parsing
```

`Constructd.Windows` targets plain `net10.0`, **not** `net10.0-windows`: the API references it and the
whole suite has to keep building and running on Linux. What only works on Windows is marked
`[SupportedOSPlatform("windows")]` and registered only when `OperatingSystem.IsWindows()`.

`Constructd.Sqlite` is the one project beyond the four the batch brief sketched: persistence is
cross-platform (so it belongs in this batch, not in a Windows follow-up), Core must stay free of
package references, and hand-written SQL does not belong in the HTTP host.

## Build, test, run

```bash
dotnet build service/Constructd.sln            # 0 warnings, 0 errors
dotnet test  service/Constructd.sln            # 1,183 tests at stage 5 on Linux

# run the whole API against the fakes (no Hyper-V, no Windows):
dotnet run --project service/src/Constructd.Api -- --fake

# the admin CLI is the same executable:
dotnet run --project service/src/Constructd.Api -- admin users list
```

`--fake` is shorthand for `Constructd:Fake=true`: the hypervisor driver, the ISO builder and the
port-forward manager become in-memory fakes, persistence defaults to memory, and the `TestIdentity`
authentication scheme is enabled — it trusts an `X-Constructd-Test-Identity` header and stands in for
Negotiate. **Never run fake mode on a real host**; the service logs a warning at startup when it is
on. Fake mode can be combined with `Constructd:Persistence=Sqlite` (fake hypervisor, real database),
which is how the persistence tests drive the API.

Without fake mode the service needs Windows, and off Windows it refuses to start rather than coming up
half-wired. On Windows it needs no Construct checkout: the Hyper-V driver's PowerShell ships in the
service package (`hyperv\HyperV.*.ps1` next to the executable, from
`src/Constructd.Windows/HyperV/Scripts`), and the service checks at startup that those files are there
— an incomplete package would otherwise surface as a VM creation failing twenty minutes in. The
SQLite stores are real in both modes.

A quick local session:

```bash
Constructd__ListenUrl=http://127.0.0.1:7999 \
Constructd__BootstrapAdmin=dev-admin \
Constructd__BootstrapAdminToken=dev-token \
dotnet run --project service/src/Constructd.Api -- --fake

curl -H 'Authorization: Bearer dev-token' http://127.0.0.1:7999/api/v1/whoami
```

## API

Everything lives under `/api/v1`, speaks JSON with camelCase properties and camelCase enum strings
(`running`, `save`, `host`), and reports errors as RFC 7807 problem documents.

The contract is [`openapi/constructd.v1.json`](openapi/constructd.v1.json), an OpenAPI 3.1 document
generated from the routes and their typed records (`Infrastructure/OpenApiContract.cs`). Every
operation's `default` response is the `Problem` schema (`type`, `title`, `status`, `detail`, and
`code` on coded problems); fields that carry secrets are marked `x-construct-secret: true`. A test
fails when the committed file differs from what the service generates. After changing a route or
a record, regenerate it and build again (the C# client below is generated from the file):

```bash
CONSTRUCTD_UPDATE_OPENAPI=1 dotnet test service/Constructd.sln --filter OpenApiDocumentTests
```

`src/Constructd.Client` is the typed C# client, generated by NSwag from that file at build time. It
leaves unset properties out of a request, so it cannot send an explicit `null`. `DeleteMedia`
answers 204 or, when the deletion runs as a job, 202 with the job; the generated method reports
that 202 as an `ApiException<JobAcceptedResponse>`.

| Route | Who | What it does |
|---|---|---|
| `GET /whoami` | any authenticated user identity | Resolved identity, role, quota. Answers for identities that are *not* enrolled too (`known: false`), which is how enrollment tells "wrong credential" from "ask your admin to add you". VM tokens are refused. |
| `POST /users` | admin | Creates a user `{name, role, maxVms, allowHostForwards?, allowNested?, allowance?}`. With `allowance` supplied, omitted `maxVms` uses the host default; the legacy request still requires `maxVms`. There is no self-registration. |
| `DELETE /users/{name}` | admin | Removes a user and revokes their tokens. Refused while they still own VMs, and for the caller's own account. |
| `POST /users/{name}/tokens` | admin | Issues an API token `{label}`; the plaintext is in the response **once** and is never stored or logged. |
| `GET /audit` | admin | Audit trail, newest first, `?limit=`. |
| `GET /vms` | user or primary token | Owned VMs (token: its primary and children); all for admin. Optional `kind=primary|child|all`, `parent`, and admin-only `owner` filters. |
| `POST /vms` | user | `{name, cpu?, ramGb, diskGb?, opts:{nested?, automaticCheckpoints?, idlePolicy?}, desired?}` → `202 {jobId, nested, nestedFromHostDefault, ignoredOptions}`. With `desired` (`{projects[], settings}`, as on a provision job) the create job stores them as the VM's settings and provisions the VM once it is reachable; the job then succeeds only when that provision did, and its result carries `provision` (the provision job's result). With `desired`, `secrets` (`gitCloneCredentialsB64`, `serveWebTokenB64`, `sudoPassword`; not `vmTokenB64` or `backupKey`, `400` for those) go to that provision as on a provision job: in the create job's memory only, dropped when it ends, and not part of the operation key's fingerprint. `nested` is the effective value; unsupported explicitly enabled options appear in `ignoredOptions`. Omit `cpu` by default to use all host logical CPUs within the supported maximum, host per-VM limit and remaining host/user CPU budgets. Name uniqueness and the quota are enforced by the insert itself. |
| `GET /vms/{name}` | owner/admin | The VM including its `publicHost`, forwards and host-administration metadata. Never exposes the VM token hash. |
| `DELETE /vms/{name}` | owner/admin | → `202 {jobId}`; accepting it fences the VM (see below) and the job removes the VM, its forwards and its SSH port. |
| `POST /vms/{name}/power` | owner/admin | `{action: start\|stop\|save}`, synchronous, returns the new state. `save` needs the driver's suspend capability. |
| `GET /vms/{name}/state` | owner/admin | Live state from the driver (and refreshes the registry). |
| `GET /vms/{name}/endpoint` | owner/admin | `{sshHost, sshPort, publicHost, forwarded: {host, port}, direct?: {host, port}}`: `forwarded` is `sshHost:sshPort`, how every client dials; `direct`, where the driver reports one, is the VM's own address, reachable from the engine's machine (design 7.2). `sshHost, sshPort, publicHost` — the service host plus the allocated forward, and the name this VM's **web** forwards are advertised under (`PublicHostPattern`, else `PublicHost`; SSH is always dialled on `sshHost`). Until that forward exists the call answers `409`: the VM sits on the host's own switch (`SwitchName`, `Default Switch` unless configured) and has no client-dialable address yet. |
| `GET /vms/{name}/forwards` | owner/admin **or that VM's own token** | Lists forwards, each with its client ack inline (see below). |
| `POST /vms/{name}/forwards` | owner/admin **or that VM's own token** | `{vmPort, label, target}` → `{id, publicPort?, url?}`. `target` defaults to `client`. |
| `DELETE /vms/{name}/forwards/{id}` | owner/admin **or that VM's own token** | Removes one forward. |
| `POST /vms/{name}/forwards/{id}/ack` | owner/admin — **not** the VM's own token | `{status: open\|error, localPort?, hostLabel?, message?}` → the updated forward. The extension reporting that it opened the port on the user's PC. |
| `GET`/`PUT /vms/{name}/idle-policy` | owner/admin | `{timeoutMinutes, action}`; the response also carries the admin cap and whether the request was clamped. |
| `POST /vms/{name}/activity` | owner/admin **or that VM's own token** | Guest heartbeat `{busy, reasons[]}`. |
| `POST /vms/{name}/usage` | owner/admin **or that VM's own token** | Guest token usage `{generatedAt, days[]}`; 204 on success. |
| `GET /host/usage?window=today\|month\|all` | enrolled user | Host totals for admins; the caller's usage otherwise, including deleted VMs. |
| `GET /vms/{name}/usage?window=today\|month\|all` | owner/admin | One registered VM's token usage. |
| `POST /vms/{name}/source` | owner/admin user | `{commit}` (40 lowercase hex) → `200` ready metadata or `202 {jobId,commit,state:"downloading"}`. Atomic VM pin and operation-key replay; primary service-managed VMs only. |
| `GET /vms/{name}/source/{commit}` | owner/admin or that VM's token | Verified original ZIP with length, ETag, `X-Construct-Source-Commit` and `X-Construct-Source-Sha256`. Another VM's token is refused. |
| `GET /host/source-cache` | admin | Items, `pinnedBy`, active readers, `committedBytes`, `maxItemBytes`, `maxTotalBytes`. |
| `POST /host/source-cache/cleanup` | admin | `202 {jobId}` for housekeeping; never evicts ready source. |
| `DELETE /host/source-cache/{commit}` | admin | `202 {jobId}`; `409 source-pinned` unless `?force=true`, `409 source-in-use` during download. |
| `GET /jobs/{id}` | job submitter/admin | Job state, progress lines, result, error. The first retrieval of a succeeded creation job also gets `result.vmToken`. |
| `GET /jobs/{id}/events` | job submitter/admin | `text/event-stream`. |
| `GET /events?since=` | enrolled user or device | `text/event-stream` of changes, see below. |

### Primary VM settings

Owner/admin user credentials can read and save desired hardware with
`GET`/`PUT /vms/{name}/cpu` (`{cpus}`) and
`GET`/`PUT /vms/{name}/memory` (`{ramGb}`, whole GiB, 1–1024).
Memory replies contain `currentRamGb`, `desiredRamGb`, `pending`, `maximumRamGb`,
`recommendedRamGb` and `appliesOn: "next-stop-start"`. CPU uses corresponding
`currentCpus`/`desiredCpus`/`maximumCpus` fields. Inventory includes nullable
`pendingCpu` and `pendingRamGb`. `/vm-defaults` supplies recommended/maximum CPU
and RAM for a new VM (`recommendedRamGb = min(8, maximumRamGb)`) and `recommendedDiskGb` (50, the size a
`POST /vms` without `diskGb` gets: the cap of a disk that grows on demand). Feature discovery advertises `primary-cpu` and `primary-memory`.

Saving reserves no RAM and does not alter the running guest. Both settings are durable,
bound to the VM creation identity, and applied CPU then RAM at confirmed Off before
start admission. Start from Saved/Paused and an Ubuntu reboot do not apply them.
A full Construct Restart applies both; the guest sees the new CPU count and fixed
RAM after boot. RAM uses `Set-ConstructVmMemory -MemoryGB` through the shared
PowerShell driver (Off-only, dynamic memory disabled, read-back verified).

`GET`/`PUT /vms/{name}/nested` is also owner/admin-only and advertises `primary-nested`.
PUT accepts `{enabled: true|false}`; GET and PUT return `current`, `desired`, `pending`,
`available`, `selectable` and `appliesOn: "next-stop-start"`. The desired setting is durable
and bound to the VM creation identity. It applies immediately when Off, or after CPU/RAM
on the next Off-to-Start transition. Saved/Paused resumes and guest reboots leave it pending.
Enabling requires the caller's nested allowance (admins bypass this policy) and an available
host capability. A driver failure leaves the desired setting pending for retry.

`GET /vms/{name}/memory-floor` (owner/admin) and `PUT` (admin only) exist on Proxmox, which
advertises `primary-memory-floor`; elsewhere they answer `409 unsupported-on-host`. PUT accepts
`{minimumRamGb: null | 0 | 1–1024}`: null follows `virtualization.minimumRamBytes`, 0 never
shrinks the VM. Both return `minimumRamGb`, `hostMinimumRamBytes`, `effectiveMinimumRamMb`
(null: never shrunk, because the floor is off or not below the VM's RAM), `ramGb`, `source`
(`vm` or `host`) and `mayEdit`. The floor becomes the VM's Proxmox `balloon` minimum.
Setting it on a running VM never shrinks the guest by itself; pvestatd's auto-ballooning
shrinks VMs toward their minimum only while node memory use is above its ballooning target
(80% by default) and grows them back when there is room. Turning it off (host null, or 0 for
the VM) gives a shrunk VM its full RAM back at once. It is applied at once, after every start
or resume, after creation and once at service start; a saved VM is locked on the node and
gets it on resume. A host-default change is applied in the background, VM by VM under each
VM's operation gate; a VM busy with an operation gets it from its own start. Because Proxmox
starts a VM at its minimum, Construct removes the floor just before a cold start and sets it
again once the VM runs, so the guest boots with all of its RAM; a start by the node itself
(onboot after a node reboot) still begins at the minimum and grows back by up to 100 MB every
10 seconds. A failed apply keeps the saved value (PUT answers `409 memory-floor-apply-failed`)
and never fails a start. A RAM resize removes a minimum that no longer fits below the new size.
A hand-set `balloon: 0` (balloon device removed) is left alone. Child VMs keep ballooning disabled.

Admins obey the VM owner's allowance. RAM maxima credit that VM's existing reservation
and assigned RAM using both model and physical-free bounds from one inventory epoch.
They are advisory; allowance is rechecked on application and capacity is checked again
by start admission. A restart atomically replaces changed CPU/RAM and saved-state
storage reservations, for increases and decreases. Unchanged holds are retained.
Hardware can already be configured while the VM remains Off if admission fails;
current values report each successful driver operation. Retry never starts after a
failed driver call. A reduced RAM allowance yields `memoryAllowanceExceeded` at apply
(synchronous start: 409; restart: job failure); PUT uses `validation`/`ramGb`.
Existing error codes and observe/enforce capacity behavior remain unchanged.

`GET`/`PUT /vms/{name}/idle-policy` applies immediately and keeps the same host timeout
cap and ForceEnabled constraint for owners and admins. There is no separate per-user
idle cap. Replies additionally expose `forceEnabled`; `off` disables idle handling,
not VM power. Idle writes change only idle fields and cannot overwrite hardware updates.
Writes retain `vm.cpu`, `vm.memory` and `vm.idle-policy` audit entries.
See [the settings contract](../docs/plans/host-vm-settings.md) for dialog/partial-save semantics.

### Host administration foundation

| Route | Who | What it does |
|---|---|---|
| `GET /health` | anonymous | Status, schema versions and feature names; authenticated callers also receive installed commit/version. |
| `GET /host/status` | admin | Installed release, health, capacity snapshot, maintenance phase, active jobs and overdue leases. Incomplete capacity is reported honestly until its backend lands. |
| `GET /host/capabilities` | user or primary token | Backend capabilities and current host policy. Unavailable adapters report `unsupported`. `kind` is the host's platform: `hyperv`, `proxmox` or `external`. |
| `GET` / `PUT /host/config` | admin | Read defaults/stored sections; atomically validate and replace supplied sections, optionally comparing each `expectedUpdatedAt`. |
| `GET /users`, `GET /users/{name}` | admin | Enabled state, allowances, effective policy, VM counts and token count; no hashes. |
| `PUT /users/{name}` | admin | Patch `role`, `enabled`, `maxVms`, `allowHostForwards`. Self-demotion/disable and removal of the last enabled admin are refused. |
| `GET` / `PUT /users/{name}/allowance` | admin | Read stored/effective allowance; replace nullable stored allowance fields. Null inherits host defaults. |
| `GET /users/{name}/tokens`, `DELETE /users/{name}/tokens/{id}` | admin | List credential metadata or revoke one token. Existing create/delete-user and issue-token routes remain. |
| `GET /vms/{name}/identity` | owner/admin or that VM's token | Kind, parent, owner, token kind, effective delegation, service version/features. Legacy tokens receive no delegation. |
| `POST /vms/{name}/guest-report` | owner/admin or that VM's token | `{event, reporter, at?, constructCommit?, outcome?}`. Independent success (`provisioned`, `reinstalled`) and `attempt` fields. Children are refused. |
| `POST` / `DELETE /vms/{name}/token` | owner/admin user | Rotate (one-time plaintext) or revoke the primary's credential. Children never receive tokens. |
| `GET` / `PUT` / `DELETE /vms/{name}/overrides` | admin | Per-primary restrictions, combined with current owner and host policy. |
| `GET /vms/{name}/children` | owner/admin or parent primary token | Classified children inventory. |
| `GET /vms/shared` | user or primary token | Accessible host-shared children; disabled owners' children are hidden from shared callers. |
| `GET /vms/{name}/capabilities` | owner/admin/parent or shared caller | Per-VM capability view, lowered by backend availability and current policy. |

`whoami` adds `enabled`, `effective` and `apiFeatures`. VM inventory adds `kind`, `parent`, sharing,
lease/resources, guest reports and separate host observations, reservations, operation metadata and
`allowedActions`. These describe current policy; authorization reads current user state on every
request. Disabling a user immediately rejects their Bearer tokens and their VMs' credentials. Legacy
VM tokens retain the forwards/activity scope plus identity, guest-report intake and token-usage intake.
New primary creation issues a `primary` token; it never grants user identity or admin access.

Discovery advertises `host-admin`, `children`, `media`, `console`, `updates`, `network`, `config-backups` and (when enabled) `source-cache`
in production and fake mode. SQLite admission, media/capacity adapters, child lifecycle,
console, updates and child connectivity are integrated. The fake admission store commits
or rolls back participating stores under one lock, including readers; its scope accepts
only synchronously completing store calls.
The persisted child runner owns operation and maintenance handles through completion.
These additions have Linux coverage; the current host probe attempt is blocked as
recorded below.

### Complete route inventory

The two tables above describe the original and host-foundation routes in detail. This is
the complete mapped surface in the current service; every path has the `/api/v1` prefix.
“Operator” below means an owner, parent primary, admin or eligible host-shared caller as
allowed for that particular child. `UserOrPrimaryToken` is only the outer authentication
gate: the resource policy is evaluated again inside every handler.

| Area | Routes | Effective access |
|---|---|---|
| Discovery | `GET /health` | Anonymous reduced body; authenticated callers additionally get release details. |
| Identity | `GET /whoami` | Any authenticated user identity; VM tokens refused. |
| Admin users | `POST /users`; `GET /users`; `GET`, `PUT`, `DELETE /users/{name}`; `GET`, `PUT /users/{name}/allowance`; `POST`, `GET /users/{name}/tokens`; `DELETE /users/{name}/tokens/{id}` | Admin. Token plaintext is returned once only. |
| Admin host | `GET /host/status`; `GET /host/capabilities`; `GET`, `PUT /host/config`; `GET /host/capacity`; `GET /host/iso-catalog` | Status/config/capacity/ISO catalog are Admin; capabilities also allow an enrolled user or primary token. |
| Audit | `GET /audit` | Admin; filters are `actor`, `target`, `action`, `since`, `limit`. |
| VM inventory | `GET /vms`; `GET /vms/{name}`; `GET /vms/{name}/state`; `GET /vms/{name}/endpoint`; `GET /vms/{name}/capabilities`; `GET /vms/{name}/children`; `GET /vms/shared` | Filtered by owner/parent/sharing; Admin sees all. A primary token sees itself and its children, subject to token kind and current policy. |
| Primary lifecycle | `POST /vms`; `POST /vms/{name}/power`; `DELETE /vms/{name}` | Enrolled user for create/power; owner/Admin for delete. Primary delete uses the cascade preview/token flow when children exist; the confirmation may carry `keep: "shared"` to leave shared children in place (a reinstall). |
| Primary identity | `GET /vms/{name}/identity`; `POST /vms/{name}/guest-report`; `POST`, `DELETE /vms/{name}/token`; `GET`, `PUT`, `DELETE /vms/{name}/overrides` | Self/owner/Admin for identity/report; owner/Admin user credential for token rotation; Admin for overrides. |
| Idle policy/activity | `GET`, `PUT /vms/{name}/idle-policy`; `POST /vms/{name}/activity` | Owner/Admin user credential for policy; the matching VM token or owner/Admin for activity. |
| Token usage | `POST /vms/{name}/usage`; `GET /host/usage`; `GET /vms/{name}/usage`; `GET /vms/{name}/agents` | Matching VM token or owner/Admin for intake; enrolled users read their own usage, admins read all. |
| Child lifecycle | `POST /vms/{parent}/children`; `POST /vms/{name}/lifecycle`; `POST /vms/{name}/lease`; `PUT /vms/{name}/sharing`; `PUT /vms/{name}/hardware`; `PUT /vms/{name}/media`; `DELETE /vms/{name}` | Parent delegate creates; operator lifecycle; owner/Admin-only lease, sharing, configuration and deletion. Shared callers cannot delete or configure. |
| Addresses/forwards | `GET /vms/{name}/addresses`; `GET`, `POST /vms/{name}/forwards`; `DELETE /vms/{name}/forwards/{id}`; `POST /vms/{name}/forwards/{id}/ack` | Existing self/owner rules for a primary; child relationship rules for a child. Ack always requires a user credential and, for a child, the owner of the `via` primary or Admin. |
| Jobs | `GET /jobs`; `GET /jobs/{id}`; `GET /jobs/{id}/events`; `POST /jobs/{id}/cancel`; `POST /jobs/{id}/retry` | Owner/initiator or Admin; retry: the VM's owner or an Admin, user credentials. Event streams replay progress and phase history, then one terminal state. |
| Provisioning | `POST /vms/{name}/jobs` (`provision`, `reinstall`, `restore`); `GET /vms/{name}/provision-status`; `GET`, `PUT /vms/{name}/desired` | Owner/Admin user credential, primaries only. See *Provisioning from the engine*. |
| Repair agent | `GET`, `POST /vms/{name}/repair`; `GET /vms/{name}/repair/{id}`; `POST /vms/{name}/repair/{id}/reply`; `DELETE /vms/{name}/repair/{id}` | Owner/Admin user credential, primaries only; a VM token cannot read or steer its own repair. See *The repair agent*. |
| Agent sign-in | `GET`, `POST`, `DELETE /vms/{name}/agents/{agent}/sign-in`; `POST /vms/{name}/agents/{agent}/sign-in/input`; `DELETE /vms/{name}/agents/{agent}/notice`; `GET /agent-notices` | The VM's owner only, with a user or device credential, primaries only: not an admin, not a VM token. See *Signing in to the coding agents* and *Token usage*. |
| Media | `GET /media`; `POST /media/acquire`; `POST /media/uploads`; `GET /media/uploads/{id}`; `PUT /media/uploads/{id}/chunks/{index}`; `POST /media/uploads/{id}/complete`; `DELETE /media/uploads/{id}`; `GET /media/{id}`; `GET /media/{id}/references`; `DELETE /media/{id}`; `POST /media/cleanup` | Owner primary/user or Admin; a shared operator gets only reduced metadata for attached media. Cleanup is Admin-only. |
| Console | `GET /vms/{name}/console/capabilities`; `POST /vms/{name}/console/sessions`; `POST /vms/{name}/console/sessions/{sid}/renew`; `DELETE /vms/{name}/console/sessions/{sid}`; `GET /vms/{name}/console/sessions/{sid}/screenshot`; `POST .../{sid}/keyboard`; `POST .../{sid}/mouse` | Current VM operator; session remains bound to its creating principal and is re-authorized on every call. |
| Host updates | `GET /host/updates/status`; `POST /host/updates/check`; `POST /host/updates/stage`; `POST /host/updates/apply`; `POST /host/updates/cancel`; `POST /host/updates/resolve` | Admin. Apply (including resume) and resolve are the only narrowly maintenance-exempt mutations. |
| Updates (12.1) | `POST /host/updates/run`; `POST /host/vms/reprovision`; `POST /me/vms/reprovision`; `GET`, `PUT /me/updates`; `GET`, `POST /vms/{name}/update` | Run and every-VM reprovision: Admin. My VMs and my setting: the calling user, their own VMs only. The VM route: that primary's own token or its owner, never another user's VM; when the owner is an admin and a host release is out, it runs the host update and, once that succeeded, reprovisions every primary that owner has on the host (a VM that changed owner meanwhile is skipped). See *Updates*. |
| Devices (8.1) | `GET /engine`; `POST /devices/enroll`; `DELETE /devices/{id}`; `PUT /engine/grants`; `DELETE /engine/grants`; `GET /sync/records/{id}`; `PUT /device/ssh-key`; `PUT /device/backup-key`; `POST /vms/{name}/backup-recipients`; `DELETE /vms/{name}/backup-recipients/{fingerprint}` | Enrol: anonymous with the device key's proof. The rest: the caller's own account; records, the SSH key and the backup key only with a device token, the SSH key always the calling device's, the recipients only on the caller's own VMs. See *Device SSH keys on VMs* and *The account's backup key on VMs*. Grants are taken only where this engine takes part in the account's store: its own store holds the account (a device registered there), or `Constructd:Sync:Stores` names one for it; elsewhere `PUT` answers `409 not-participating` and the account keeps the vault in the table. `DELETE /engine/grants` withdraws the caller's `D` and `K` from an engine that does not take part, with the profile replica and the records it wrote for the account in its own store; `409 account-store` where it does take part. |
| Key vault | `GET`, `PUT /vault/entries`; `PUT /vault/settings`; `POST /vms/{name}/vault/unlock`; `GET /vault/leases`; `DELETE /vault/leases/{id}`; `GET`, `POST /vault/devices`; `DELETE /vault/devices/{id}`; `GET /vault/activity` | The caller's own vault only (an admin gets no access to other users' vaults); unlock: owner of a running primary. |
| Key vault approvals | `GET /vault/approvals`; `POST /vault/approvals/{id}`; `GET /vault/files`; `POST /vault/files/{id}`; `GET /vault/device` | The owner or one of their paired devices (`VaultDevice`); `/vault/device` is device-only. |
| Key vault guest | `POST /vms/{name}/vault/requests`; `GET /vms/{name}/vault/requests/{id}?wait=`; `GET /vms/{name}/vault/scrubs`; `POST /vms/{name}/vault/scrubs/{id}` | That primary VM's own token; a child answers `403 vault-child`. |
| HTTPS forwards | `GET /host/https`; `PUT`, `DELETE /host/https/certificate`; `GET /vms/{name}/https` | Host routes: admins. The VM route: the VM's own token or its owner; it says whether `construct expose --https` can work for that VM ([docs/https-forwards.md](../docs/https-forwards.md)). |
| Config backups | `POST /vms/{name}/backups`; `PUT /vms/{name}/backups/{id}/keys`; `PUT /vms/{name}/backups/{id}/content`; `POST /vms/{name}/backups/report`; `POST /vms/{name}/backups/{id}/restored`; `DELETE /vms/{name}/backups/{id}`; `GET /vms/{name}/backups`; `GET /vms/{name}/backups/status`; `GET /vms/{name}/backups/{id}/content`; `GET /vms/{name}/backups/{id}/keys`; `POST /vms/{name}/backups/request`; `GET`, `PUT /vms/{name}/backups/settings` | Upload, report and restored: that primary's own token only. Reads: the token or the owner/Admin. Delete: the owner/Admin any backup, the token only its own open session. Request and settings: owner/Admin user credential. A child answers `409 not-a-primary`. See *Config backups*. |

There is deliberately no child-media content download route and no interactive-video
console route.

`/host/status`, `/host/config`, `/host/windows`, the update history in `/host/updates/status` and
`/host/iso-catalog` answer typed records in the contract (`HostStatusResponse`, `HostConfigResponse`,
`HostWindowsResponse`, `HostUpdateHistoryEntry`, `IsoCatalogResponse`) with the JSON they always wrote;
`HostWireShapeTests` pins every property path against `tests/Constructd.Tests/Api/host-wire-shape.txt`.

### Provisioning from the engine

`POST /vms/{name}/jobs` with `{kind: "provision", requestId, commit?, desired?, deferProjectCommands?, secrets?}`
answers `202 {jobId, kind, replayed}`. The job does on the guest what `Provision-AgentVM.ps1` does: it
turns the cached release source (`commit`, default the engine's installed commit) into the PowerShell's
archive, uploads and unpacks it, runs `bin/provision.sh` with the PowerShell's environment for the same
settings, parses the result block, runs the deferred project phase when asked, reads
`/etc/construct/provisioned.env`, and applies the PowerShell's reboot rule. Steps: `start` (only for a VM that was off,
below), `source`, `copy`, `provision`, `restore` (only with a backup to restore), `project-commands`, `applied`, `finish`;
progress lines carry `{step, state, percent?}` and the job's `phase` is the step it is in.

A provision a user asks for starts a VM that is off, saved or paused first: `POST /vms/{name}/jobs`, `POST /jobs/{id}/retry`,
`POST /vms/{name}/update` and each VM of `POST /me/vms/reprovision`. Its first step, `start` ("Starting the VM"), starts the VM
with the Start button's rules (`LifecycleStart`: pending hardware settings, admission and capacity) under the VM gate the job
already holds, then waits up to `StartedVmSshWaitSeconds` (5 minutes) for the guest to answer over SSH and provisions it as
usual. The VM stays running afterwards. A start the engine refuses fails the job in that step with `start-refused` and the
reason in plain words (for example too little free memory on the host); a guest that does not answer in time fails it with
`guest-unreachable` ("The VM started but did not answer over SSH within 5 minutes"). Neither gets a repair agent, since
there is nothing on the guest to repair. A VM that runs is provisioned without a start. The engine's own provisions never
start a VM (*Updates*), and the repair agent's retry runs on a VM that was just running. A `reinstall` or `restore` job does
not start a stopped VM: a reinstall fails in its `backup` step and a restore in its `restore` step when the VM is off (a
restore of a VM with no address is refused with `vm-endpoint-unknown` before a job exists).

One bar per job: a create, reinstall, provision or restore names its sub-steps as they start (the engine's steps,
`Downloading ISO`, `Building image`, `Installing Ubuntu`, and every `provision.sh` section, which prints
`::construct-step LABEL|TITLE` before it runs), and a sub-step that measures itself moves the bar within its share
(the ISO download, the T3 download through `::construct-progress PERCENT`). Each progress line then also carries
`overall` (0 to 99 while the job runs, never going back) and `label` (the sub-step in one to three words), and the job
carries `overall: {percent, label}` from its latest line, `percent` 100 once it succeeded. A sub-step weighs what it took
in the last successful run of the same kind on the VM (else of any VM; equal weights without one); the plans are
`progress-plan:<kind>[:<vm>]` in the host config store. Markers never reach the job log.

A provision whose only failures are optional guest steps (`provision.sh` exit 3) succeeds: `result.succeeded` stays
true, `result.failedSteps` and the fix prompt name them, and the job carries their titles as `warnings`. A deferred
project phase that breaks off (no result block, another exit) fails the job, `project-commands-failed`.

- `requestId` identifies the click: the same id returns the job it started (`replayed: true`). One
  job per VM: a second provision or a lifecycle job answers `409 operation-in-progress`.
- `desired` (`{projects[], settings}`) replaces the VM's stored settings; without it the stored ones
  are used, so a retry or a reprovision needs no client (`409 desired-state-missing` before the first).
- `secrets` (`vmTokenB64`, `gitCloneCredentialsB64`, `serveWebTokenB64`, `sudoPassword`) live in the
  job's memory only. They reach the guest on SSH stdin, into a 0600 file the root shell sources and
  removes; they are never in an argument, and every progress line, error and result is filtered for
  them before it is stored. A retried job is sent them again. A sudo that wants a password the job
  was not given fails the step with `secret-missing`. `gitCloneCredentialsB64` comes from the device
  agent, which adds the device's git credentials to a job started from a device; a job started without
  one (a VM reprovisioning itself, the update follow-up, the repair agent's retry) clones with what the
  VM kept (`~/.git-credentials` and its git config). A reinstall stages the clone credentials for its
  main run and again for the deferred project phase after the restore, where they are tried before the
  restored store.
- Cancellation (`POST /jobs/{id}/cancel`) takes effect at the next step boundary. A job cut off by a
  restart is failed with the step it reached; running it again starts from the beginning.
- A failed job's `result` has `failedStep`, `code`, the guest's `failedSteps` and the `fixPrompt` for
  the repair agent (the PowerShell's autofix prompt).

The engine connects as the seed user (`Iso:SeedUser`, or the configured user of an external VM) with
the bootstrap key next to `Iso:BootstrapPublicKeyPath`, accepting new host keys into `ssh/known_hosts`
beside the database. `GET /vms/{name}/provision-status` answers `settingsChanged`, `newerPayload` and
`hardwareChanged` (design 7.5) with what each is computed from.

`GET /vms/{name}/desired` answers the stored settings `{desired: {projects[], settings}, hash, updatedAt, updatedBy}`
(all null before any are stored); `PUT` with `{projects[], settings}` stores them and changes nothing in the VM, so
`settingsChanged` turns true until a provision ran with them. Stored settings belong to the VM they were stored for:
a VM created again under the name (by anyone) starts without them. `settings.swapSizeGb` is the guest's swap file
(`SWAP_SIZE_GB`, `docs/provisioning.md`, *Swap file*): `auto` or a whole number of GiB from 0 to 128, anything else is
a 400 naming the field; null keeps the VM's saved choice.

The same route starts the two other jobs of a VM's life:

- `{kind: "reinstall", requestId, commit?, desired?, freshImage?}` rebuilds the VM with no device online
  (design 10.2, S29). Steps: `media` (the new VM's install media, built or the published one taken before anything
  happens to the VM: a host that cannot get them fails here with `media-unavailable` and leaves the VM as it is),
  `backup` (the job makes an RSA key pair, enrols its public half on the VM
  with `construct backup recipients add`, opens the host's `pre-reinstall` request and runs
  `construct backup create`, then unwraps the backup's key with its private half and has the VM
  `verify` it), `delete` (the hypervisor VM only: record, forwards and settings stay), `create` (the
  same CPU, memory, disk and nested setting through the driver and a new VM token), then the provision
  steps with the stored settings and a `restore` step (`construct backup restore --from-host`, the key
  on stdin) before the project commands. The backup carries the VM's SSH host keys and the restore puts
  them back (S29), so the key stored in `ssh/known_hosts` stays: from the create to the restore the job
  trusts the new VM's key from a file of its own (`known_hosts.reinstall-<job>`), after it the stored one
  again. A backup without host keys (an older one), or a job that fails past the create, removes the
  stored key of the address, so the next connection learns the key the VM presents; a provision job
  never replaces one. A `restore` job whose backup changed the VM's host keys removes it as well. The backup is wrapped for the user's keys as before; the
  job's own recipient is removed again after the restore, and from the old VM when the job fails
  before the delete. Nothing is deleted without a verified, host-requested (pinned) backup. Needs
  backups enabled on the host; an external machine is refused.
- `{kind: "restore", requestId, backupId, secrets: {backupKey}}` restores a stored backup into the
  running VM; `backupKey` is the backup's key a device unwrapped. Step: `restore`; for a `pre-reinstall` backup
  also `project-commands`, the project phase of `provision.sh` with the VM's stored settings, since what the
  commands need came back with the backup (failed project steps are the job's warnings).

`POST /jobs/{id}/retry` (`{secrets?}`) starts the same kind of job again for the same VM with its stored settings
and the engine's installed commit: a failed `provision`, `reinstall` or `restore` (a restore with its backup's key in
`secrets.backupKey` again, and in `backupId` when the failed restore recorded none because a restart cut it off before it ran) → `202 {jobId, kind, replayed}`. Other kinds answer `409 not-retryable`, a job that did not
fail `409 job-not-failed`, a job of an earlier VM under the name `409 vm-changed`, and a job with a later
provision, reinstall or restore on the VM after it `409 job-superseded`. The retry's request id is `retry:<id>`, so a
second click answers the retry already started. The rules below hold for a retry as for any repeated job.

Retries: the job key's private half lives in the job's memory only. After a reinstall failed past the
delete it stays in memory for an hour, and a retry gets the media and starts at `create` with the same backup and key; a
retry after an engine restart rebuilds and provisions the VM and succeeds with `code: restore-needs-device`,
`restoreNeeded: true`, the `backupId` and its `backupCreatedAt`: a client turns that into a one-click restore of
exactly that backup by a device (a `restore` job). A restore is recorded before the guest
starts it: a restore of the same backup that did not finish is not run again (`restore-already-ran`),
and a reinstall whose restore started never deletes the VM again; both say what to do by hand. These
records (`reinstall:<vm>`, `restore:<vm>` in the host config store) hold backup ids, a fingerprint and
times, never a key.

### Device SSH keys on VMs

A device reaches its user's VMs over SSH (forwards, notifications, open actions). It registers one
OpenSSH public key with `PUT /device/ssh-key {publicKey}` (device token only; a new key replaces the
device's old one). For every account that granted this engine `D`, the engine keeps the keys of the
account's active devices in `/root/.ssh/authorized_keys` of each primary VM the account owns: root,
because the device's alias and tunnels connect as root, as the old client's did. Each line ends in
`construct-device:<device id>`; a write replaces exactly those lines and keeps every other line. The
engine writes at the end of each provision (before the reboot), when a device registers or is revoked
here, when the profile sync loop reads a revocation from the device records, and at the next heartbeat
of a VM it could not reach then. What was written where is kept in memory: after a restart every
running VM is written once more.

### The repair agent

When a `provision`, `reinstall` or `restore` job fails in a guest step (a provision or reinstall with
`failedSteps`, a restore whose guest side failed), or a `provision` or `reinstall` succeeds although optional
guest steps failed (its `warnings`), the engine starts the repair agent on the VM (design 11.5,
S26) unless the host setting `repair.auto` (`PUT /host/config`, default `true`) is off. It runs
`bin/construct-repair-agent.sh` as root over SSH with the job's part of the prompt (the `fixPrompt`, the end of
the job's log); the script adds `config/repair-prompt.md` and reports JSON lines. When the
run rebooted the VM, the repair waits up to five minutes for SSH first. For a job that succeeded with warnings,
the prompt says the job finished and which steps failed, and the T3 Code thread is named after the warnings
(`--warned`).

By default (owner, 2026-11-21) the script starts the repair as a T3 Code thread in the VM (`--via t3`: `t3 thread
start` in the project "Construct repair", folder `/var/lib/construct/repair`) and follows its runs with `t3 thread
show`; the user follows and answers it in T3 Code. The session's `t3Thread` names the thread (`environmentId`, the
VM's T3 environment; `threadId`; `title`), and a device opens it through the device agent: T3 Desktop takes
`t3code://threads/{environmentId}/{threadId}` on its command line, the web UI opens without it. The `t3` CLI cannot
stop a thread: ending the session ends Construct's following and the retry, and the thread goes on in T3 Code. With
the host setting `repair.chat` (default `false`), or when T3 Code is not installed or running on the VM or cannot
start the thread, the script runs Claude Code, Codex or OpenCode directly, without question or plan tools, and the
user answers in Construct's chat under the failed job.

- `GET /vms/{name}/repair?after=SEQ` answers the VM's latest session: `state` (`working`, `waiting` for a
  reply, `ended`), `outcome` (`fixed`, `stopped`, `superseded`, `error`), the agent (`agent`, `via`: `t3`/`t3` or
  `claude`, `codex`, `opencode`/`direct`), the T3 Code thread (`t3Thread`), and its kept `lines` after `SEQ` (the last 400: `start`, `note`, `text`,
  `tool`, `error`, `turn`, `run`, `end`, `reply`, `retry`, `log`). `GET /vms/{name}/repair/{id}` reads one session.
- `POST /vms/{name}/repair` starts one for the VM's latest lifecycle job when it failed or succeeded with warnings
  (`409 no-failed-job`, `not-repairable`, `repair-running`, `operation-in-progress`).
- `POST /vms/{name}/repair/{id}/reply` `{text}` writes one line to the agent's stdin; the agent continues the
  same conversation (a T3 Code thread gets it with `t3 thread send`). `409 repair-ended` once it is over. The text
  never reaches a command line.
- `DELETE /vms/{name}/repair/{id}` ends it: stdin closes, the connection goes, and
  `construct-repair-agent.sh --stop` ends the agent's process group on the VM.
- The change stream announces `repair.started`, `repair.output` (at most once a second) and `repair.ended`
  with the session id and the VM, to the VM's owner and admins.
- `startedHere` is true only for the device that started the repair, read with its device token: the one whose
  device token asked for the failed job (an automatic repair) or for the repair itself (`POST`). The engine
  remembers the device of each `provision`, `reinstall` and `restore` asked for with a device token (`POST
  /vms/{name}/jobs`, `POST /jobs/{id}/retry`, `POST /vms/{name}/update`, and each job of `POST /me/vms/reprovision`)
  in memory, for the latest 500 jobs; jobs the engine starts itself (the host update's follow-up, the retry after a
  fix) have none. No device id is in any answer. That device's agent opens T3 Desktop on the session's thread by
  itself (design 11.5).

One session per VM. A job that takes the VM's operation gate (a provision, a power action, a hardware change,
a delete) ends the repair first and waits until its processes on the VM are gone (`outcome: superseded`);
background passes that only look at the VM do not. When the agent ends saying it fixed the cause, the engine
retries the failed job once by the retry route's rules (`retryJobId`, or `retryRefused` with the reason: a
restore needs its backup's key from a device), and a retry that fails or ends with warnings again starts no second
automatic repair; a repair by hand still can. After the fix of a job with warnings the engine runs a `provision` of
the VM with its stored settings instead, under the same rules and marking, never the reinstall again (it would undo a
fix made inside the VM). The output can hold what the VM holds: it lives in the engine's memory only, never in the
database or a log. On clean shutdown the engine saves identifiers and timestamps for active T3
repairs. On startup it follows the existing thread for the same VM and latest job if the repair
started less than a day ago. Direct sessions end on restart. A crash can lose the follower.

### Signing in to the coding agents

The owner signs in to a VM's coding agents from the client (design 11.8, S34): the engine runs the agent's own
sign-in on the VM, as root over SSH, through `bin/construct-agent-sign-in.py`, which starts it under a
pseudo-terminal and reports what the terminal shows (`claude auth login`, `codex login --device-auth`,
`opencode auth login`, `agy acp --login`; the Antigravity sign-in is copied into T3 Code's own Antigravity home
as well).

- `POST /vms/{name}/agents/{agent}/sign-in` (`agent`: `claude-code`, `codex`, `opencode`, `antigravity`) starts
  it and answers `202` with the session: `state` (`running`, `ended`), `outcome` (`done`, `failed`, `stopped`,
  `error`), `text` (the terminal's whole text now, links and codes as the CLI wrote them), `revision` (counts its
  changes), `browser` (the last link the CLI opened, `{url, port}`, `port` when it returns to a loopback port on
  the VM) and, after the end, `signedIn` as the VM checked it. A sign-in already running on the VM ends first. The
  optional body `{browser: true}` says the client forwards such a port from its own machine (a device agent):
  Codex then runs `codex login` instead of `codex login --device-auth`; `{provider: "openrouter"}` (OpenCode only)
  runs `opencode auth login openrouter`, which asks for an OpenRouter API key, sent as `secret`.
- `GET /vms/{name}/agents/{agent}/sign-in` reads it (`404 no-sign-in` when none ran since the engine started or
  another agent's came after it).
- `POST .../sign-in/input` `{text, session}` types the text and Enter into the terminal (empty: Enter alone),
  `{key, session}` presses `up` or `down` for a list the sign-in shows, `{secret, session}` types an API key and
  Enter once the CLI's prompt has turned the terminal's echo off, and blots it out of the screen; at most 4096
  characters, no control characters; `session` is the sign-in's id; `409 sign-in-ended` once it is over or a newer
  sign-in took its place. Only refused input is audited, never its text.
- `DELETE .../sign-in?session=<id>` ends that sign-in: stdin closes and `construct-agent-sign-in.py --stop` ends
  its process group. One that is over, or that a newer one replaced, is left as it is.
- The change stream announces `agent-sign-in.started`, `agent-sign-in.output` (at most four times a second) and
  `agent-sign-in.ended` with the session id and the VM, to the owner only.

When it ends, the VM's check (`signedIn`, and the agent's version) goes into the VM's agent report, so
`GET /vms/{name}/agents` shows it at once. The terminal's text can hold one-time codes and sign-in links: it lives
in the engine's memory only while the sign-in runs, never in the database, a log or the audit log; once it ended
only its outcome and `signedIn` stay (`text` is empty), and an engine restart ends every session. A sign-in that
cannot start answers `409 sign-in-not-started`. A sign-in takes no lock on the VM; one nobody finishes ends on the
VM after twenty minutes.

### The account's backup key on VMs

A VM encrypts its backups to the recipients enrolled on it (`construct backup recipients`). The
account's recipient is `B.pub` (plan 8.2); its private half stays on devices. A device registers it
once with `PUT /device/backup-key {publicKey}` (device token only; an RSA key of at least 3072 bits as
PEM; kept in clear in `engine-keys.db`, it is public), as the agent does at every enrolment and
connect. The engine enrols it (label `construct-account`, the key on stdin) at the end of each
provision, before the reboot, and at the end of each adoption; a failure there is a line in the job's
output, not a failure. A device of the VM's owner (no admin override; `403 devices-only` without a device token, `404` for a VM
that is not the caller's) asks for it with `POST
/vms/{name}/backup-recipients` (`{fingerprint}`; `409 no-backup-key` before a key is registered, `502
vm-unreachable`) and removes another recipient, an old per-PC key, with `DELETE
/vms/{name}/backup-recipients/{fingerprint}`. The engine removes one only while the account's key is
listed on that VM (`409 account-key-not-enrolled` otherwise) and never the account's own key (`409
account-key`), so a VM always keeps a recipient a device holds.

### Key vault on hosted VMs

The contract is [docs/plans/key-vault-hosted.md](../docs/plans/key-vault-hosted.md); the user guide
is [docs/key-vault.md](../docs/key-vault.md). One vault per user, synchronized from the Companion
(`GET`/`PUT /vault/entries`, merge rule: larger `updatedAt` wins, ties go to the larger `updatedBy`,
tombstones kept 30 days). Payloads are AES-256-GCM under the user's key `K` and never decrypted for
sync. In `available` mode `K` is wrapped with the host's own `vault-master.key` (DPAPI LocalMachine on
Windows, root-only `/etc/constructd/keys` on Proxmox); in `locked` mode it lives in RAM per VM after
`POST /vms/{name}/vault/unlock` and is dropped on stop, save, idle stop/save, any observed non-running
state (checked every 30 s), the deletion fence and restart. Before the Companion's first
`PUT /vault/settings`, guest operations other than `list`/`status` answer `locked`.

Guests post the spool contract's request document; answers that need no user come back at once
(`200`), the rest as `202 {id}` to long-poll (`?wait=` up to 25 s: `200` answer, `204` pending, `404`
unknown or already picked up). Pending approvals live in memory; the first answer wins (`409
already-decided`). An approve of a lease request may carry `ttlSeconds` (60 to 86400), the duration the user chose; the lease then
lasts that long instead of what the VM asked for. Leases, pending scrubs, scrub jobs and file decisions are durable; agent logs are
redacted without asking and every other hit waits in `GET /vault/files`. The heartbeat reply
carries `"vaultScrub": true` while a scrub job can be delivered to that VM (with the config-backup
fields below when those are due too), and is `204` when nothing is due.

The phone pages are served anonymously at `/vault/` and `/vault/pair` (strict CSP, no inline code).
Their base URL, used for the pairing QR code and a pending request's `approveUrl`, is the host config
value `vault.webUrl` (Host Administration, admins only), else `Constructd:VaultWebUrl`, else
`https://<PublicHost>:<listen port>`. `GET` and `POST /vault/devices` return it as `webUrl` with
`webUrlSource` (`hostConfig`, `option` or `default`), so the Companion can tell a self-signed default
apart. The pairing page never follows a T3 Code link on its own origin;
`Constructd:Vault:SchedulerEnabled=false` stops the 10 s lease/approval/scrub tick (tests).
Discovery advertises `key-vault`.

### Config backups

The contract is [docs/plans/host-config-backups.md](../docs/plans/host-config-backups.md); the user
guide is [docs/remote-host.md](../docs/remote-host.md#6b-config-backups-on-the-host). A primary VM
backs up its config export to the host, encrypted in the guest (`construct backup`): the host stores
an age payload and a keys file whose recipients are RSA keys of the user's PCs, and can open
neither. Backups belong to *(owner, VM name)*, not to one VM incarnation: a reinstalled VM of the
same owner and name sees its predecessor's backups, another owner reusing the name sees none, and
nothing about a backup refers to the `vms` row, so it survives the VM's deletion. Discovery
advertises `config-backups` on both platforms.

**Trigger.** `POST /vms/{name}/activity` answers `200` with only the fields that are true, else `204`:
`{"vaultScrub": true, "backupDue": true, "backupTrigger": "scheduled"|"manual"|"pre-reinstall"}`. A backup is due
(primaries only) when the host has backups enabled and is not draining for maintenance, no
host-requested upload session of the VM is open (a slot session never holds it back), and either the
host's request is open (less than an hour old; due even when the VM is busy), or the effective
interval is above 0, the last success is at least one interval old (no success yet: due since the VM
was created) and the last attempt at least `min(interval, 6 h)` old. A due scheduled backup waits for
a heartbeat without work in progress until it has been due for six hours; an open SSH connection
alone (`reasons: ["ssh-session"]`, e.g. the client's notification watch) does not count as work
(`BackupSchedule.BusyForBackup`). The rule is
`Core/Logic/BackupSchedule.cs`; the guest decides nothing on its own.

**Host request and slot** (docs/plans/construct-platform-design.md 10.2). The host keeps one open
request per VM (`request_pending_at`, `request_trigger`), valid one hour: a due scheduled backup opens
it in the heartbeat reply, `POST …/backups/request` opens it for the owner (`manual` or
`pre-reinstall`). The first `POST …/backups` while it is open consumes it: the session is
host-requested (`origin` `host`) with the request's trigger whatever the VM sent, and an open slot
session is cancelled. Any other `POST …/backups` is a slot upload (`origin` `slot`, trigger `slot`):
one open session per VM, at most one opened per 30 minutes (`429 slot-too-soon` with
`retryAfterSeconds`), an open slot session nothing uploads into expires after 30 minutes, and a
complete one replaces the previous slot content. Slot uploads never touch `lastAttemptAt`,
`lastSuccessAt`, the failure streak or the request. A report counts for the schedule only while a
request is open (it is the attempt and consumes the request), or once for the host-requested attempt
just made (less than two hours old, without a result yet; the attempt time stays); any other report
is accepted and ignored. Rows from before migration 881 have no `origin` and count as host-requested.

| Route | Caller | Request → reply |
|---|---|---|
| `POST /vms/{name}/backups` | VM | `{"trigger":"scheduled"\|"manual"\|"pre-reinstall","estimatedBytes","fileCount"?}` → `201 {"id","maxBytes","kind"}`; `403 backups-disabled`; `409 backup-in-progress`; `429 slot-too-soon`; `507 host-disk-space` / `backup-quota`; `503 maintenance` while the host drains. `trigger` is only checked for form: the host decides (see above). Consuming the request (even when refused for space) sets `lastAttemptAt`. |
| `PUT /vms/{name}/backups/{id}/keys` | VM | The keys JSON (≤ 64 KiB, `format` `construct-backup-keys/1`, `backupId` = `{id}`, 1–32 recipients with a 64-hex `fingerprint`, a label matching `^[A-Za-z0-9._ -]{1,64}$` and base64 `wrapped`) → `204`; `400 validation` (with `field`); `409 backup-not-open`. Stored as sent. |
| `PUT /vms/{name}/backups/{id}/content` | VM | `application/octet-stream`, with a length or chunked → `200 {"id","sizeBytes","sha256","createdAt","kind"}`; `409 backup-keys-missing` / `backup-not-open`; `413 backup-too-large`; `507 host-disk-space`. Any failure removes the partial file and closes the session; a host-requested session records the failure (not as a new attempt, and a request opened since stays open). |
| `DELETE /vms/{name}/backups/{id}[?confirm=true]` | VM (its own open session) / owner, Admin (any) | `204`; `404`; `409 backup-protected` for the protected backup without `confirm=true`. Deleting a session under a running upload cancels the upload. |
| `POST`, `DELETE /vms/{name}/backups/{id}/pin` | owner, Admin | Pins a complete host-requested backup for `pinDays` from now (`409 backup-is-slot` for the slot) / releases a pin → `204`; `404`. |
| `POST /vms/{name}/backups/report` | VM | `{"trigger","result":"skipped"\|"failed"\|"enrolled","reason","detail"}` (reason: lowercase code such as `vm-disk-space`, `no-recipients`, `export-failed`, `upload-failed`, `host-refused`, `verify-failed`; detail ≤ 500 characters) → `204`. `skipped`/`failed` count only as described under *Host request and slot*: with an open request they record the attempt and the failure, start the failure streak and consume the request. `enrolled` (the guest enrolled a PC key) clears a `no-recipients` failure, its streak and the attempt time, so the next heartbeat asks for a backup again; any other failure stays. |
| `POST /vms/{name}/backups/{id}/restored` | VM | → `204` (audited only; a VM token never unpins); `404`. |
| `GET /vms/{name}/backups` | VM, owner, Admin | `{"backups":[{"id","createdAt","trigger","sizeBytes","sha256","pinnedUntil","kind","pinned","protected","fileCount"}]}`: complete backups, newest first; `pinnedUntil` is null once a pin has passed; `kind` is `slot`, `scheduled`, `requested` or `pre-reinstall`; `fileCount` is null unless the guest sent one. |
| `GET /vms/{name}/backups/{id}/content` | VM, owner, Admin | The payload with `Content-Length` and `ETag: "<sha256>"`. |
| `GET /vms/{name}/backups/{id}/keys` | VM, owner, Admin | The keys JSON. |
| `GET /vms/{name}/backups/status` | VM, owner, Admin | `{"enabled","lastAttemptAt","lastSuccessAt","lastFailure":{"at","trigger","reason","detail"}\|null,"failingSince","requestPending","count","totalBytes","nextDueAt"}`. `failingSince` is set by the first failure or skip after a success and cleared by a success; `nextDueAt` is null when scheduling is off. |
| `POST /vms/{name}/backups/request` | owner, Admin | Optional `{"trigger":"manual"\|"pre-reinstall"}` (default `manual`) → `202 {"requestPending":true,"trigger"}`; `403 backups-disabled`. Replaces an open request. |
| `GET` / `PUT /vms/{name}/backups/settings` | owner, Admin | `{"intervalHours":null\|0..720,"keep":null\|1..maxKeep}` → `{"intervalHours","keep","effective":{"enabled","intervalHours","keep"},"host":{"enabled","intervalHours","keep","maxKeep"}}`; `400 validation`. `null` is the host default; `intervalHours: 0` turns scheduled backups off for the VM (manual and pre-reinstall still work). A host interval of 0 turns them off for every VM. |

`{id}` is 32 lowercase hex (route constraint `{id:regex(^[0-9a-f]{{32}}$)}`). Mutating routes are
audited as `backup.create`, `backup.keys`, `backup.upload`, `backup.delete`, `backup.report`,
`backup.restored`, `backup.pin`, `backup.unpin`, `backup.request` and `backup.settings`, with ids, sizes and reason codes, never
content or the guest's free-text detail.

**Storage.** `Constructd:Backups:RootDir` (default `backups` next to the database; the installers set
`/var/lib/constructd/backups` and `C:\ProgramData\Construct\service\backups` and harden it like the
media directory; both updaters treat it as preserved data). Payloads live at
`<root>/<first 16 hex of sha256(lowercase owner)>/<lowercase vm>/<id>.age`, `<id>.age.partial` while
uploading; no directory on the way may be a link. Keys files and state live in the `backups` and
`backup_vms` tables (migrations 880 and 881). The upload is streamed, never buffered: the request lifts the
server's body limit for itself, hashes and counts while writing, stops at `maxBytes` and re-checks
the free space every 64 MiB, and holds a non-mutation maintenance handle (`backup-upload`) so an
update drains it rather than cutting it off. Opening a session requires
`free − max(estimatedBytes, last size of its kind) × 1.2 ≥ minFreeBytes`. Two budgets per VM, so
neither uses the other's space: a host-requested session needs
`stored host-requested total + max(estimatedBytes, last size) ≤ quota` (`maxBytesPerVm`, 20 GiB when
null) and gets `maxBytes = min(free − minFreeBytes, quota − stored host-requested total)`; a slot session
needs `max(estimatedBytes, last slot size) ≤ slotMaxBytes` and gets `min(free − minFreeBytes,
slotMaxBytes)`, so the slot holds at most twice that while a new one is staged. The budgets are
accounting, not reserved disk. A quota has to leave room for one more backup than are kept, plus the
protected one, because old backups are removed only after a new one is complete
(`(minHorizonDays / intervalDays + keep + 1) × typical size` is safe).

**Rotation** (`Core/Logic/BackupRotation.cs`, after every completed host-requested backup and
hourly). Only host-requested backups rotate. Pinned backups (`pinnedUntil` in the future) stay and do
not count. Of the rest the union of these stays:
`keep` 1 the newest; 2 the newest and the newest created before the start of the current week; ≥ 3
the `keep − 2` newest, the newest before the week start and the newest before the month start (weeks
start Monday 00:00 UTC, months on the 1st 00:00 UTC). When slots coincide, the next newest backups fill the free places.
Whatever `keep` says, the protected backup stays: the newest complete host-requested backup at least
`minHorizonDays` old, and until one is that old, the oldest; when the slots above do not keep it, it is
kept on top of them. A host-requested `pre-reinstall` backup is pinned for `pinDays` after its creation;
the owner releases a pin with `DELETE …/pin`.

**Cleanup** (`BackupCleanupService`, hourly, skipped during maintenance): rotation for every pair;
open sessions older than two hours that nothing is uploading into are deleted, as are partial files
nothing is writing and payload files without a row; expired requests are cleared; a pair with no VM
of that owner and name gets `vm_missing_since` (cleared when such a VM exists again), and once that is
older than `retainDeletedDays` all its backups and its state are deleted.

**Host config section `backups`** (`GET`/`PUT /host/config`):

| Field | Default | Valid | Meaning |
|---|---|---|---|
| `enabled` | `true` | | Off refuses new sessions and requests (`403 backups-disabled`); stored backups stay readable. |
| `intervalHours` | `24` | 0–720 | Default schedule; 0 means no scheduled backups on this host. |
| `keep` | `4` | 1–`maxKeep` | Default number kept per VM. |
| `maxKeep` | `10` | `keep`–50 | Upper bound for a VM's own `keep`. |
| `pinDays` | `14` | 1–365 | How long a `pre-reinstall` backup is pinned. |
| `retainDeletedDays` | `14` | 0–3650 | How long backups outlive their VM. |
| `minFreeBytes` | `5368709120` (5 GiB) | ≥ 0 | Free space the host keeps on the backup file system. |
| `maxBytesPerVm` | `null` | null or ≥ 64 MiB | The quota of one VM's host-requested backups and their staging; null is 20 GiB. |

Service settings (`Constructd:Backups:…` in `appsettings.json`): `SlotMaxBytes` (2 GiB), the largest
slot upload, and `MinHorizonDays` (30), the retention horizon.

### Jobs, the event stream and the one-time secret

Nothing terminal about a job becomes visible before its terminal state is durable: while that write is
in flight `GET /jobs/{id}` still reports the running state, subscribers keep waiting, and the one-time
token cannot be consumed. A crash in that window therefore looks like an interrupted job — which the
startup recovery pass marks failed — and never like a completed job whose state was lost.

Long operations answer `202 {jobId}` plus a `Location` header. `GET /jobs/{id}/events` emits one
`event: progress` per line — replaying the lines already recorded, so a client that attaches late (or
reconnects) still sees the whole log — and then exactly one terminal `event: state` carrying the
finished job, after which the stream ends.

`GET /events?since=` is the engine's change stream (design 6.1). Each event names what changed and
its id, never the state, and a client re-reads what it shows: `vm.created`, `vm.changed`, `vm.power`
(the power state changed), `vm.deleted` (id = the VM's name); `job.started`, `job.progress` (at most once
a second per job), `job.ended`; `backup.added`, `backup.removed`; `update.offered` (a channel offers a
release commit the host does not run; admins only), `update.finished` (a host update reached its end);
`vault.approval.added`, `vault.approval.ended`, `vault.entry-request.added`, `vault.entry-request.ended`
(a vault approval or a `construct secret ask` was filed; it was answered, declined, expired or its VM went;
id = the request's id), `vault.file.added`, `vault.file.ended` (a scrub found a file outside the agent logs that
still holds a secret; the user kept, redacted or deleted it, or its VM went; id = the file decision's id). Vault events go to the owner's account only, never to an admin of another account.
`data` is `{seq, type, id, vm}`, and the SSE `id` is `seq`. A caller hears only of what it may read: its
own VMs and backups, jobs it owns or initiated, finished host updates; an admin hears of everything.
Without `since`, or when the events after it are gone (more than 1000 behind, or an earlier run of the
engine), the stream starts with `reset {seq}`: reload, then resume from that `seq`. A stream ends after
five minutes and the client resumes with its cursor, so who may hear of what is judged again. Guest reports, host
observations and leases arrive too often to be announced; they are read with the VM.

Current job kinds are `create-vm`, `remove-vm`, `parent-cascade-delete`, `child-create`,
`child-delete`, `vm-shutdown`, `vm-restart`, `media-acquire`, `media-verify`,
`media-cleanup`, `source-fetch`, `source-cleanup` and `host-update`. Child/update jobs persist their latest `phase`; SSE
clients receive `phase` events in addition to progress and terminal state. Job results
never contain credentials. `GET /jobs` accepts `kind`, `state`, `vm`, `since` and `limit`;
cancel is best-effort and cannot undo an external action that already completed.

```
event: progress
data: {"at":"2026-09-01T20:44:16+00:00","text":"building autoinstall ISO for work-vm"}

event: state
data: {"id":"…","kind":"create-vm","state":"succeeded",
       "result":{"name":"work-vm","endpoint":{"sshHost":"…","sshPort":2201,"publicHost":"…"},"vmToken":"<once>"}}
```

The VM creation job is the hybrid split of plan §4.4: build the ISO → create the VM → wait for SSH →
detach the install media → allocate the SSH forward → issue the VM-scoped token. The client then runs
`Provision-AgentVM.ps1` against the returned endpoint, so user secrets never transit here.
A create request with `desired` adds one step: the engine provisions the new VM itself, as a `provision` job would
(the new VM token reaches the guest as a provision secret, the stale host key of its address is dropped), so nothing
depends on a client staying open. A failed provision fails the create job with `result.provision` (failed step, code,
fix prompt) and leaves the VM and its stored settings in place; a `provision` job runs it again. The token of a
failed job is not handed out.

**The VM-scoped token is a one-time secret.** The wire shape is
`result: {name, endpoint, vmToken}`, but only the first two are durable: the stored job result carries
no secret at all, and the token lives in the engine's memory until it is consumed. The first
authorized retrieval of a succeeded creation job — `GET /jobs/{id}` or the terminal SSE event — gets
it merged into `result.vmToken`; every later retrieval, every SSE reconnect and everything after a
restart sees `vmToken: null` while `name` and `endpoint` stay.

"Consumed" means exactly that: the secret is taken when the response is *composed*, not when the
client acknowledges it, so a response lost in transit loses the token. That is deliberate: nothing
about the delivery is retriable without weakening "once".

**An owner or admin can rotate a VM token.** `POST /vms/{name}/token {kind?: "primary"|"legacy"}`
returns `{vmToken, kind, issuedAt}` once and immediately invalidates the previous hash. The default
kind is `primary`; existing migrated tokens remain `legacy` until explicitly rotated. `DELETE` on
the same route revokes the credential. VM tokens themselves cannot rotate it. Reprovision with
`Provision-AgentVM.ps1 -RotateVmToken` to rotate and deliver the replacement through the existing
SSH stdin secret channel; ordinary reprovisioning does not rotate.

If any creation step fails, the job rolls back: the partially created VM is removed from the
hypervisor (an orphan VM would keep consuming disk while its name was handed back), the ports are
released and the registry record is deleted — which frees the name and the quota slot. The rollback
never masks the original failure.

Jobs are authorized by their submitter (or an admin), not by the VM they mention: a delete job
outlives the VM record, and a create job hands out a secret.

### Token usage

Both host platforms advertise the `usage` API feature. Guests post daily totals
for `claude`, `codex` and `opencode`; see the [report payload](../docs/expose.md#token-usage-reports).
Intake validates up to 200 distinct tool/date rows, 64 models per row and model
names of at most 128 characters. Token counts are non-negative signed 64-bit
integers. Costs must fit a non-negative signed 64-bit micro-dollar value; fractions
smaller than one micro-dollar are truncated. Invalid batches write nothing.
Successful telemetry does not enter the audit log; refused and failed requests do.

The usage report also carries the VM's coding agents, `agents: [{tool, version, signedIn?}]` (`claude`, `codex`,
`opencode`, `antigravity`, `t3`; the first semver of each CLI's `--version`; `signedIn` by
`construct-agent-sign-in.py --status`, each CLI's cheapest check), and the guest posts it with `days: []` when only
agents changed. The engine keeps the last list per VM (bound to the VM's creation time, in the host config store). `GET
/vms/{name}/agents` (owner/Admin) answers `{reportedAt, agents: [{tool, name, version, latest, updateAvailable, signedIn,
lostAt}]}`; `latest` is read where the old panel read it (npm for Claude Code and T3 Code, honouring the VM's T3 channel,
GitHub releases for Codex and OpenCode), cached for six hours and null when unreachable. A report without `agents`
leaves the stored list alone; an agent whose check did not answer keeps the `signedIn` the VM reported last.

A lost sign-in (design S36): when a report says an agent that was signed in is signed out, and the agent is one of
the VM's desired coding agents, the engine notes it with the report (`lostAt`), so it survives a restart, and
announces `agent-notice.changed` (the agent's tool id and the VM) to the owner only. It goes when a report or a
sign-in through the engine finds the agent signed in, or the agent leaves the VM. `GET /agent-notices` lists the
caller's own VMs' lost sign-ins (`{notices: [{vm, agent, name, at}]}`, `agent` as the sign-in routes take it);
`DELETE /vms/{name}/agents/{agent}/notice` (the owner only) puts one away, and it comes back only after the agent
was signed in and lost again. The guest's checks see a sign-in that ended where the CLI says when (Claude Code's
`loginExpiresAt`, an Antigravity token without a refresh token); none sees one revoked at the provider before the
agent next uses it.

Usage reads return `{window, generatedAt, totals:{tokens,costUsd}, byUser, byVm}`.
User rows include `user`, `tokens`, `costUsd`, `vms`, `lastReportedAt` and `tools`.
VM rows include `vm`, `user`, `deleted`, `tokens`, `costUsd`, `lastReportedAt` and
`tools`. Each tool entry has `tool`, `tokens` and `costUsd`. Missing `window` means
`today`; unknown windows return 400. Windows use UTC calendar dates. Last report
time is the host's receipt time, independent of the guest's `generatedAt` clock.

M830 stores `token_usage` independently of the VM registry. Its key includes VM
name, incarnation, tool and date, so a recreated VM cannot overwrite a former
owner's usage. Legacy VMs without an incarnation use their creation timestamp.
Deletion marks retained rows through a database trigger. Daily rows take precedence
over a monthly backfill for the same incarnation/tool/month. A partially reported
month can therefore undercount history, as described in [Host usage](../docs/control-panel.md#host-usage).
The daily cleanup worker reads `host_config.usage.retentionDays`, default 400,
and skips maintenance. Daily rows expire by their usage date; monthly rows expire
when the month's final day is outside the retention window. `all` means all retained
usage, including deleted VMs, rather than an unbounded lifetime total.

### Authentication and authorization

| Scheme | Credential | Notes |
|---|---|---|
| `Bearer` | `Authorization: Bearer <secret>` | Admin-issued user token. |
| `VmToken` | `Authorization: VmToken <secret>` | The scoped token injected into a VM at provision time. |
| `Negotiate` | Kerberos/NTLM | **Registered only when `OperatingSystem.IsWindows()`** (`Auth/AuthenticationSetup.cs`). |
| `TestIdentity` | `X-Constructd-Test-Identity: <name>` | Negotiate stand-in, **fake mode only**. |
| `VaultDevice` | `Authorization: VaultDevice <secret>` | A phone paired for key-vault approvals; honoured only on `/vault/approvals*`, `/vault/files*` and `/vault/device`. |

The scheme is chosen per request from the `Authorization` header. Whatever the scheme, the resulting
identity is mapped onto a `User` record by `UserClaimsTransformation`, which is where the role comes
from — the store is authoritative on every request, so deleting a user or changing their role takes
effect immediately.

Policies (`Auth/AuthorizationSetup.cs`):

- `any-user-identity` — any authenticated user identity, enrolled or not (`/whoami` only).
- `user` — an enrolled user; VM tokens are rejected, because they carry no "known user" claim.
- `admin` — an enrolled user with the `Admin` role.
- `vm-scoped` — an enrolled user **or** a VM token; the route then does the resource check.
- `vm-owner-or-admin` / `vm-self-or-owner-or-admin` — resource-based checks against the `Vm`,
  implemented on top of the pure `Ownership` helpers.

A VM-scoped token can report its own activity and token usage in addition to the
forward and delegation routes described above. Usage reads require an enrolled user
credential. Usage writes to another VM are refused, even when both VMs have the same owner.

A VM that exists but belongs to somebody else answers `403`, not `404`; an unknown VM answers `404`.

**Deleting is fenced.** Accepting `DELETE /vms/{name}` immediately marks the VM `deleting` and revokes
its scoped token in the same write; if the removal job then cannot be queued, that write is rolled back
so the VM is operable again (fence cleared, token intact) rather than fenced forever with no job to
finish the job. From that moment the two callers see different things, and the difference is the point:

- **The guest is locked out at authentication.** Its token hash is gone, so every call it makes —
  including the forward and heartbeat routes it is otherwise entitled to — is `401`. It never reaches
  the fence.
- **An authenticated owner or admin gets `409` from the fenced routes**: `POST /vms/{name}/power`,
  `POST` and `DELETE` on `/vms/{name}/forwards`, `PUT /vms/{name}/idle-policy` and
  `POST /vms/{name}/activity` and `POST /vms/{name}/usage`. Reads still work and report `deleting: true`.

`DELETE /vms/{name}` itself carries **no** fence check, so a second delete while the first removal job
is still running is accepted rather than refused: it re-writes the same fence and queues a **second**
removal job. Jobs are not serialized per VM, so the two run concurrently and their completions can
race — both can pass the driver's initial "does this VM exist" lookup before either reaches the
removal, leaving the loser to fail on a VM that is already gone. Nothing is corrupted by that (the
fence and the token revocation are the same write either way), but "the duplicate is harmless" is not
something the code guarantees, and a per-VM job gate would be the way to make it so.

The forward manager re-checks the same fact inside the per-VM gate it holds while tearing forwards
down, so nothing can be attached behind the job's back and survive the VM (an orphan forward would
otherwise be re-materialized at the next startup).

Host-target forwards are gated on the **VM owner's** `AllowHostForwards` flag, not the caller's, so
an admin acting on someone else's VM cannot route around that restriction.

### The client-forward ack relay (plan §4.6)

A `host` forward is something the service *does*; a `client` forward is something the service only
*records*, because the port opens on the user's PC: the extension spawns its own `ssh -N -L` tunnel
to the VM the window is driving.
The extension's forwarder module (`extension/src/forwarder.js`, `extension/ARCHITECTURE.md`
§Forwards) is the other end.

```
guest CLI ──POST /forwards {target:client}──►  service  ◄──GET /forwards── extension
   (VM token)                                     │                          │ opens localhost:<port>
          ◄────GET /forwards, polling─────────────┘  ◄──POST …/{id}/ack──────┘
          prints http://localhost:<port>/
```

**A VM may not ack its own forward.** The ack route is the one forward route that answers `403` to a
VM-scoped token: the guest *asks* whether a port opened on the user's PC, and a VM that could also
*answer* would be able to hand its own agents a link to a port nothing is listening on. Owner or
admin only, and only for a forward that really belongs to that VM (`404` otherwise) and really has
target `client` (`409` for a host forward, which the service materializes itself).

The ack is stored on the forward and **replaces** any earlier one — the extension re-acks after
re-establishing a tunnel — and it is durable, so a service restart does not tell a guest that a link
it already printed is "not open yet" while the tunnel is still up.

The list projects it **inline and flat**:

```json
{"id":"…","vmName":"work-vm","vmPort":5173,"publicPort":null,"target":"client","label":"vite dev",
 "created":"…","url":"http://alice-pc:18800/","status":"open","localPort":18800,
 "hostLabel":"alice-pc","message":"","ackedAt":"…"}
```

- `url` is `http://<hostLabel>:<localPort>/` when the extension reported a host label, and
  `http://localhost:<localPort>/` when it did not (the default — an untouched install opens a
  loopback-only tunnel). An **unacked** client forward has `url: null`, and so does an `error` ack:
  the CLI reads `url` first, so filling it in for a failure would make it print a dead link instead
  of the reason.
- `status` is absent until somebody acks, then `open` or `error`; `message` carries the reason for
  an `error`.
- **Flat is load-bearing.** `bin/construct-expose.sh` falls back to a purely textual parser on a VM
  without `jq` — it splits the array on `{…}` and greps flat `"key": value` pairs — so a nested
  `ack` object would be invisible there. `ExposeCliContractTests` re-implements that parser and runs
  it against the real serialized bytes of the real routes.
- `hostLabel` and `message` are trimmed, stripped of control characters and capped: both are echoed
  to a CLI that prints them, so a newline in either would let one field forge another line of
  `construct expose --list`'s output.
- `hostLabel` is then held to **one** wire form (`ForwardHost`, specified in
  [`docs/expose.md`](../docs/expose.md#the-host-label-rule)): a host name, or a **bare** IP literal
  — a bracketed IPv6 value is unwrapped, a zone id and anything that is not an address are dropped.
  `url` adds the brackets back exactly once, so the link this service builds and the one the guest
  CLI builds from the same fields are the same string. Interpolating the label as it stood printed
  `http://fe80::1:5173/` here while the CLI printed `http://[[fe80::1]]:5173/`.

### Auditing

Every mutating call (`POST`/`PUT`/`DELETE`) writes exactly one audit entry, whatever the outcome. That
is structural rather than a habit: `AuditMiddleware` sits between authentication and authorization and
therefore wraps everything that can decide a request's outcome —

- an authorization refusal (401/403) that never reaches the handler,
- a model-binding failure such as malformed JSON, which happens before the handler runs,
- the handler's own answer, including validation errors and conflicts,
- an exception thrown by a handler dependency (a driver, a store), which would otherwise leave no
  trace at all.

Handlers only contribute detail (`http.SetAuditDetail(...)`); they never write entries, so nothing can
double-record or forget, and a test asserts that every mutating route carries `AuditActionMetadata`.

**No failure text is ever repeated verbatim — not even to the log.** A dependency's exception can carry
a whole command line, and with it a VM's seed password, in its message, its stack trace, its `Data` or
an inner exception. So everything the service records — job errors, job progress lines, audit details,
problem responses and log entries — carries only `SafeError.Describe(...)`: the message of exceptions
the service composed itself (`VmNotReachableException`, `PortRangeExhaustedException`), and otherwise
just the exception type.

The exception object is never handed to a logger, because a rendered log entry includes all of those
fields. That is why `RequestOutcomeMiddleware` is the **outermost** middleware and the service registers
no framework exception handler above it: everything in the pipeline fails into the sanitizer, including
routing and the authentication handlers — the one place where a presented plaintext token is in scope.
The job engine takes a diagnostics callback that receives the safe description, and the idle scheduler
logs the description the engine hands back.

This is the service's own boundary, not a request on the implementations behind the interfaces. Tests
drive failures whose messages contain a sentinel secret through the request path, a background job, the
idle engine, the forward manager and token validation (with the presented token as the sentinel), and
assert the sentinel appears in no response, no audit entry, no job state, no SSE stream, no database
file, and in no captured log entry — the test host captures logs through an `ILoggerProvider` that
renders message, state, exception and `Data`.

Job bodies and the idle engine audit separately (`vm.create.completed`, `vm.idle-save`, …) with the
actor `system` where the service acted on its own. Secrets never appear in an audit detail.

Heartbeats are mutations and are therefore audited too. They are frequent (one per VM per report
interval), so `GET /audit` is paged and audit retention is an admin concern.

### Idle policy (plan §4.7)

A VM is idle only when **both** signals say so, continuously for the whole timeout window:

1. no live connections through any of its forwards, and
2. no in-guest activity — a `busy` heartbeat keeps the VM alive **even with zero connections**,
   which is the entire point of unattended agents.

Silence buys the guest a grace window of `ReportIntervalMinutes × MissingReportGraceMultiple`, and
only when that window has expired does the timeout start running: a `busy` report that goes stale
counts as idle from the end of its grace window (never retroactively from the report), and a VM that
has never reported at all counts as idle only a grace window after it was last seen active. A timeout
shorter than the grace window therefore still waits for the grace. An explicit `busy: false` report
needs no grace — the guest itself says it is idle.

The decision logic is the pure `IdleEvaluator`; `IdlePolicyEngine` gathers the signals, applies the
decision through the driver and audit-logs it; `IdleSchedulerService` ticks it once a minute (and is
switched off in tests, which drive `TickAsync` — or the engine — directly). `Idle:SchedulerEnabled`
switches the idle evaluation and its memory-pressure phase; the same loop also carries the host power reconcile below,
which has its own setting.

Users set their own VM's policy; the admin sets the service-wide default and an optional cap. The cap
is applied when a policy is stored **and** when it is evaluated, so lowering it also affects VMs
configured earlier.

Memory pressure can save an idle VM before its timeout on Hyper-V and Proxmox. By default it
starts above 90% measured RAM use or 50% swap use, then continues until RAM falls below 80%
and swap is no longer above its threshold. It saves to disk; it never shuts down or resumes a
VM. Users resume saved VMs themselves. Connections, a fresh busy heartbeat, queued or running
jobs, and child jobs under a primary all block a save. An effective idle policy of Off or timeout
0 also excludes the VM. Missing heartbeats retain the normal grace window.

Candidates closest to their idle timeout go first, with larger resident RAM breaking ties.
The scheduler attempts one save per tick, at least 60 seconds apart, and requires a measurement
taken after the previous save completed. Inventory must be no older than twice
`capacity.reconcileSeconds`; missing memory data prevents action. Storage-only inventory problems
do not invalidate usable memory measurements. Newly observed or restarted VMs get the same
10-minute cooldown as pressure-saved VMs. Swap-triggered saves below the RAM low-water mark
still attempt one VM before remeasuring, because resident RAM cannot predict swap reclamation.

Admins edit `memoryPressure` in the Configuration tab or replace the section through
`PUT /host/config`; `enabled: false` switches it off. `GET /host/capabilities` includes the
section under `policy.memoryPressure`. `GET /host/status` includes `memoryPressure` with
`enabled`, `state`, `lastAction`, `usedPercent` and `detail`. Saves are audited as
`vm.pressure-save`; VM inventory carries `savedBy: "memory-pressure"` while that saved state
is current. The RAM card shows the status and last save, and the VM list shows the cause.
If every VM is busy, the host stays under pressure and the panel reports insufficient idle VMs.

### Keeping the host awake (plan §4.13)

A host that sleeps takes every VM on it down with it. The field host did exactly that overnight —
S3, reason "System Idle", with VMs that were expected to keep serving. So the service holds a
**Windows power availability request** (`PowerCreateRequest` / `PowerSetRequest`,
`PowerRequestSystemRequired`) for as long as at least one VM in its registry is `Running`, and clears
it when none is.

- **The rule is pure.** `HostPowerPlanner` maps the VM states to "required, because *n* VM(s)
  running" or "not required". `HostPowerCoordinator` applies that through `IHostPowerGuard`.
- **No second poller.** The reconcile hangs off the idle scheduler's tick, which already refreshes
  every VM's state from the hypervisor and writes it to the registry — so "is anything running" is
  read once, from the registry, right after it has been refreshed. A VM started or stopped through
  the API therefore changes the request within one tick (`Idle:TickSeconds`, 60 s by default), and a
  restart of the service reconciles **before** its first tick.
- **One loop, two independent switches.** `Idle:SchedulerEnabled` and `Power:KeepHostAwake` are
  read separately: the composition root registers the loop when **either** is on, and a tick runs
  only the halves that are wanted. Turning idle-saving off therefore does not quietly stop the host
  staying awake, and vice versa.
- **One request, held for the service's lifetime.** `HostPowerGuardBase` makes the guard idempotent
  and thread-safe: only an actual transition reaches the platform, a failed acquire is retried on the
  next tick rather than remembered as done, and whatever is still held is released when the container
  disposes the guard at shutdown. Acquiring and releasing are logged at Information with the reason.
- **Only `SystemRequired`.** The display may still sleep, and away mode (`PowerRequestAwayModeRequired`)
  is for media playback, not for a machine nobody is sitting at.
- Off Windows and in fake mode the guard is `NullHostPowerGuard` and nothing at all happens, which is
  why none of this needs a platform branch above the interface.

To see it on the host:

```powershell
powercfg /requests     # SYSTEM: [PROCESS] …\Constructd.Api.exe  Construct agent VMs are running
```

The request stops the **idle** timer; it does not stop somebody closing a laptop lid or an explicit
"Sleep". The installer therefore also reports the host's own sleep timeouts and offers to switch the
AC ones off — see *Installing on a host*, `-KeepHostAwake`. Set `Constructd:Power:KeepHostAwake` to
`false` on a host whose power plan is managed elsewhere; the service then never takes a request.

## Configuration

Bound from the `Constructd` section of `appsettings.json`, from environment variables
(`Constructd__PublicHost=…`, `Constructd__Idle__MaxTimeoutMinutes=…`), or from the command line.

| Key | Default | Meaning |
|---|---|---|
| `Fake` | `false` | Use the in-memory hypervisor/ISO/forward fakes (`--fake`). Development only. |
| `Backend` | `hyperv` | The platform: `hyperv` (this Windows host) or `proxmox` (the service runs on a Proxmox VE node — see *The Proxmox platform* and `docs/proxmox-host.md`). |
| `Negotiate:Enabled` | – (Windows: on, elsewhere: off) | Register the Kerberos/NTLM scheme. On Linux this needs a keytab for `HTTP/<PublicHost>` (`KRB5_KTNAME`), which `install-construct-host.sh --keytab` installs. |
| `Negotiate:DomainName` / `Negotiate:Realm` | – | Map a Kerberos principal `user@REALM` onto `DOMAIN\user` (the form a Windows host and the user store use). Empty `Realm` maps every realm. |
| `Proxmox:Node` / `Storage` / `ImageVolume` / `SnippetStorage` / `SnippetDir` / `Bridge` / `CpuType` / `QmPath` / `PveshPath` | this host / `local-lvm` / `local:import/construct-ubuntu-noble-xfs-amd64.qcow2` / `local` / `/var/lib/vz/snippets` / `vmbr0` / `host` / `qm` / `pvesh` | The Proxmox platform's node, VM-disk storage, cached cloud image, snippet storage and directory, guest bridge, QEMU CPU type and the two commands. Only read with `Backend = proxmox`. |
| `Proxmox:CpuTypeWithoutNesting` | `x86-64-v2-AES` | CPU model used for guests with nesting disabled; must not expose VMX/SVM. `Proxmox:CpuType` is used when nesting is enabled. |
| `Proxmox:ConsolePorts:Start` / `:End` | `5900` / `5999` | Inclusive TCP range for session-bound VNC proxies on `ListenAddress`, advertised through `PublicHost`. Must be within `1-65535` and not overlap SSH or app forwarding ranges. The primary must reach it over a trusted LAN; VNC on this hop is unencrypted. |
| `BrowserConsoleEnabled` | `true` | Enable the trusted browser gateway's per-session Hyper-V VMConnect credentials or Proxmox VNC proxies. Explicit `false` disables connection issuance. |
| `Persistence` | `Sqlite` (`Memory` in fake mode) | Where users, tokens, VMs, jobs and the audit trail live. |
| `DatabasePath` | `constructd.db` | SQLite file; on a real host under `C:\ProgramData\Construct\service\`. |
| `FileLog:Directory` / `:RetentionDays` / `:Enabled` | `logs` next to the database / `14` / `true` | The service's own log file, `constructd-yyyyMMdd.log`, one per UTC day. The Windows event log and journald keep what they had; this file also carries what they only categorise: a failed driver script's error text (`powershell: …`, `qm: …`) and a driver-reported error. Off in fake mode unless a directory is given. |
| `ListenUrl` | `https://0.0.0.0:7462` | What the service listens on. |
| `CertPath` / `CertPassword` | – | PFX for TLS. |
| `CertThumbprint` | – | Certificate from `LocalMachine\My` (what the client pins at enrollment). |
| `PreviousCertPath` / `PreviousCertPassword` / `PreviousCertThumbprint` | – | The certificate the host presented before a rename of its public host. It stays in service for handshakes without SNI (address-based URLs) and for names the current certificate does not own alone, so clients that pinned it keep working; see [docs/proxmox-host.md](../docs/proxmox-host.md#renaming-the-host). The updater's loopback health check pins it while it is set (on Windows from `PreviousCertThumbprint`, as for `CertThumbprint`). |
| `ScriptsDir` | – | The installer's scripts (the host package's `scripts\`), which the host updater refreshes. The Windows service itself reads nothing from it; on Proxmox it holds `bin/provision.sh`. |
| `Solo` | `false` | A single PC's own engine, written by `Install-ConstructHost.ps1 -Solo`; enables `GET/PUT /api/v1/host/lan-access`. |
| `WslDistro` | `Ubuntu` | WSL distro used for the ISO build. Empty uses WSL's default distro (no `-d`). |
| `PublicHost` | `localhost` | LAN name/IP that endpoints and forwards are advertised on, and what the API certificate is bound to. |
| `PublicHostPattern` | – (empty) | Per-VM host name template, e.g. `{name}.vpn.example`. With a wildcard DNS record pointing at this host, every VM gets its OWN name, so two VMs' web UIs are separate origins (browsers scope cookies by host, not by port). `{name}` must appear exactly once and the pattern must render to a valid DNS name for every VM name — checked at startup. Empty = every VM is advertised on `PublicHost`. The certificate is unaffected. |
| `Https:CertificateDirectory` | – (`https` next to the database) | Where the HTTPS-forward certificate chain and key are kept (owner-only files). Set through `PUT /host/https/certificate`, `constructd admin https import` or the host administration UI ([docs/https-forwards.md](../docs/https-forwards.md)). |
| `Https:VaultRelayPort` | `0` (any free port) | Loopback port of the internal plain-HTTP endpoint the shared HTTPS port relays the vault pages to; it answers only the vault page routes. |
| `VaultWebUrl` | – (empty) | Base URL of the key vault's phone pages (`/vault/`, `/vault/pair`) for a reverse proxy with a public certificate. Empty = `https://<PublicHost>:<ListenUrl port>`. The host config value `vault.webUrl` (Host Administration) takes precedence. |
| `SwitchName` | `Default Switch` | Hyper-V virtual switch new VMs are attached to. |
| `VmStorageRoot` | – (empty) | Folder the per-VM VHDX is created in. Empty leaves the path to the driver, i.e. Hyper-V's own default folder — the same location a local install uses. |
| `ListenAddress` | `0.0.0.0` | `listenaddress=` of the host's portproxy rules. Narrow it to one LAN address on a multi-homed host. |
| `PowerShellPath` | `powershell.exe` | Windows PowerShell used for the Hyper-V driver. **Windows PowerShell 5.1, not `pwsh`** — that is what the repo's drivers target. |
| `WslPath` | `wsl.exe` | WSL launcher used for the ISO build. |
| `NetshPath` | `netsh.exe` | netsh used for the port-proxy rules. |
| `SshForwardPorts:Start` / `:End` | `2201` / `2299` | Per-VM SSH forward range. |
| `AppForwardPorts:Start` / `:End` | `2300` / `2999` | Range for `construct expose --to host`. Must not overlap the SSH range. |
| `MaxForwardsPerVm` | `100` | Cap on extra forwards per VM, enforced inside the forward manager; `0` or negative means no per-VM cap. The forward port ranges bound the total either way. At the cap a request gets 403 `forward-limit`, which says how to make room (docs/expose.md). |
| `VmReachableTimeoutMinutes` | `30` | How long creation waits for SSH. |
| `StartedVmSshWaitSeconds` | `300` | How long a provision that started its stopped VM first waits for the guest to answer over SSH. |
| `AuditQueryLimit` | `200` | Default page size of `GET /audit`. |
| `Idle:SchedulerEnabled` | `true` | Run the background evaluator. |
| `ForwardReconcileSeconds` | `30` | Retry host forward reconciliation after boot and VM IP changes; independent of idle/power settings. Minimum 5 s; `0` disables periodic passes. |
| `Idle:TickSeconds` | `60` | Evaluation interval. |
| `Idle:DefaultTimeoutMinutes` | `120` | Policy a new VM gets. |
| `Idle:DefaultAction` | `Save` | `Save`, `Shutdown` or `Off`. |
| `Idle:MaxTimeoutMinutes` | `0` (no cap) | Admin cap on user-chosen timeouts. |
| `Idle:ForceEnabled` | `false` | With a cap set, also forbid switching idling off. |
| `Idle:ReportIntervalMinutes` | `5` | Interval the guest reporter posts at. |
| `Idle:MissingReportGraceMultiple` | `3` | Intervals of silence before the guest counts as idle. |
| `Lease:SchedulerEnabled` | `true` | Runs child lease expiry/retry ticks. This is a test/diagnostic switch; normal hosts leave it enabled. |
| `Power:KeepHostAwake` | `true` | Hold a Windows power availability request while at least one service-managed VM is `Running`, so the host does not sleep under it (*Keeping the host awake*). `false` never takes one. Independent of `Idle:SchedulerEnabled`, though both ride the same loop. No effect off Windows or in fake mode. |
| `Iso:Mode` | `Prebuilt` | Which ISO build strategy is in effect: `Prebuilt` (compatibility alias for on-demand native catalog media) or `PerVm` (the service builds one ISO per VM through WSL). `Native` uses the .NET tool and catalog; `InGuest` and `HypervisorHost` remain planned and refused at startup. See *ISO build strategies*. |
| `Iso:NativeBuilderPath` | `<ScriptsDir>\.construct-tools\iso\Construct.Iso.exe` | Self-contained native builder resolved by the installer; empty uses this path. |
| `Iso:HostnameSource` | `hyperv-kvp` | Where a guest built from generic media takes its hostname at first boot (`VM_HOSTNAME_SOURCE`). `cloud-init-metadata` is planned for Proxmox / NoCloud / ConfigDrive. |
| `Iso:SeedUser` | `construct` | Seed user of the unattended install. |
| `Iso:BootstrapPublicKeyPath` | `<ScriptsDir>\keys\bootstrap_ed25519.pub` | Bootstrap key injected into the ISO. |
| `Iso:SourcePath` | – | The Ubuntu ISO to remaster. Set this **or** `Iso:SourceUrl`; a path wins and is never downloaded or deleted. |
| `Iso:SourceUrl` | – | Where to fetch the source ISO when no path is set. With neither set (the engine an agent installs for one PC), the engine takes the current 24.04 live-server image that `https://releases.ubuntu.com/24.04/SHA256SUMS` names, checks it against that list, and keeps it in the cache; the line stays 24.04, only its point release moves, and an older point release's image goes once the new one is in place. Offline, the newest kept image is used. |
| `Iso:Sha256` | – | Expected SHA-256 of the source ISO. Empty skips the check; when set it is verified on **every** use, not only after the download. |
| `Iso:CacheDir` | `C:\ProgramData\Construct\service\iso` | Holds the downloaded source ISO and the ISO catalog (versioned media, sidecars, `current.pointer`). |
| `Iso:SourceId` | `ubuntu-server-minimal` | `SOURCE_ID` of `bin/build-autoinstall-iso.sh` (`ubuntu-server` for the standard set). |
| `HostAdmin:Capacity:Mode` | `Observe` | Bootstrap capacity policy when no stored section exists. Used when no stored capacity section exists; migrated hosts remain in observe mode. |
| `HostAdmin:Media:RootDir` | `C:\ProgramData\Construct\service\media` | Private child-media files and partial uploads; the installer hardens it with the data directory. |
| `HostAdmin:Source:Enabled` | `true` | Advertise `source-cache`; when false, source routes return `409 unsupported-capability`. |
| `HostAdmin:Source:RootDir` | `<data>\source` | Private flat ZIP/part cache, hardened by the installer; existing settings survive upgrades. Must not overlap ISO, media or updates roots. |
| `HostAdmin:Source:MaxItemBytes` | `268435456` | Maximum declared size of one source ZIP (256 MiB). |
| `HostAdmin:Source:MaxTotalBytes` | `2147483648` | Hard host-wide byte cap (2 GiB), at least MaxItemBytes; no eviction. |
| `HostAdmin:Source:FakeReleaseDir` | empty | Fake mode only: `host-<commit>/manifest.json` plus its source ZIP. Ignored in production. |
| `Backups:RootDir` | `<data>\backups` | Encrypted config backups of the VMs (*Config backups*); created on first use, hardened by the installers, preserved by the updaters. Must not overlap the ISO, media, source or updates roots. Fake mode without a value uses a temporary directory. |
| `BootstrapAdmin` | – | Identity seeded as the first admin when the user store is empty. |
| `BootstrapAdminMaxVms` | `10` | Quota for that admin. |
| `BootstrapAdminToken` | – | Optional plaintext token for the bootstrap admin (hashed at startup). Only for hosts that cannot use Negotiate; remove it once a real token has been issued. |

Host policy is stored separately in `host_config` and takes precedence over bootstrap defaults.
`GET /host/config` returns each section's fields plus `source` and `updatedAt`. `PUT` accepts one or
more complete sections (all required fields present); optional fields omitted become null. Invalid
sections roll back the entire request. `expectedUpdatedAt: null` requires that no stored section
exists; a timestamp requires an exact match. A conflict returns `409 config-conflict`.

| Section | Configuration fields | Default when no row exists |
|---|---|---|
| `capacity` | `mode`, `ramHeadroomBytes`, `storageHeadroomBytes`, `cpuBudget`, `maxVcpusPerVm`, `reconcileSeconds`, `orphanReservationTimeoutSeconds` | `observe`, null RAM headroom, 20 GiB storage headroom, null CPU/per-VM caps, 60 s reconcile, 600 s orphan timeout |
| `memoryPressure` | `enabled`, `highWaterPercent`, `lowWaterPercent`, `swapHighWaterPercent`, `minSecondsBetweenSaves`, `cooldownMinutesAfterSave` | `true`, 90%, 80%, 50%, 60 seconds, 10 minutes |
| `usage` | `retentionDays`, from 1 to 36500 | `400`; pruned every 24 hours |
| `userDefaults` | `maxPrimaries`, `allowChildCreation`, `maxRetainedChildren`, `cpuBudget`, `ramBudgetBytes`, `storageBudgetBytes`, `maxChildLifetimeSeconds`, `allowNeverLifetime`, `allowSharing` | `1, true, 1, null, null, null, null, true, true` in field order |
| `userCaps` | Caps on retained children, CPU/RAM/storage, lifetime, never-lifetime and sharing; null leaves the value uncapped. | every cap null |
| `lifecycle` | `gracefulShutdownTimeoutSeconds`, `leaseTickSeconds`, `leaseRetrySeconds` | `300, 30, 600` seconds |
| `media` | `maxBytes`, `maxItemsPerUser`, `uploadChunkBytes`, `uploadTtlHours`, `acquireTimeoutMinutes`, `allowHttp`, `unreferencedTtlHours` | 16 GiB, 20 items, 8 MiB chunks, 24 h, 180 min, HTTP allowed, no automatic unreferenced cleanup |
| `network` | `hostForwardsEnabled`, `directAddressReporting`, `defaultMode`, `ownerMaySwitchMode` | `true`, `true`, `"relayed"`, `false` |
| `virtualization` | `nestedDefault`, `nestedSelectable`, `minimumRamBytes` (Proxmox: the RAM auto-ballooning may shrink a running primary to; null = off, otherwise at least 1 GiB; omitted in a replacement = 6 GiB; changes apply to running VMs at once) | `true`, `true`, 6 GiB |
| `updates` | `repository`, `channel`, `drainTimeoutMinutes`, `healthTimeoutSeconds` | `permissionBRICK/The-Construct`, `main`, 60 min, 120 s |
| `vault` | `webUrl`: the https address phones use for the key vault's approval page, e.g. a reverse proxy with a trusted certificate that forwards `/vault/` and `/api/v1/vault/` here. An https origin with an optional port and no path, query or fragment (`http` only for a loopback host); it must not share an origin with any T3 Code address. Overrides `Constructd:VaultWebUrl` | null: `Constructd:VaultWebUrl`, else the service's own address |
| `https` | `sharedPort`: the port (usually 443) on which each VM's main HTTPS forward is served under the VM's own name, every HTTPS forward as `<vm>-<name>`, and the vault pages under the host of `vault.webUrl`; null = off; must not be inside a forward range or the API port. `startOnRequest`: opening a stopped or saved VM's HTTPS address starts it ([docs/https-forwards.md](../docs/https-forwards.md)) | null, `true` |

When `capacity.ramHeadroomBytes` is null, RAM headroom is `max(1 GiB, total RAM / 8)`
on Proxmox and `max(4 GiB, total RAM / 8)` on Hyper-V. A configured byte value,
including zero, overrides either default.

Memory-pressure thresholds require `0 < lowWaterPercent < highWaterPercent <= 100`.
`swapHighWaterPercent` accepts 0–100, where 0 ignores swap; the save interval must be positive
and the cooldown non-negative. The policy uses measured usage independently of capacity's
Observe/Enforce admission mode.

Disabling `network.hostForwardsEnabled` refuses new primary host forwards immediately; the default
preserves existing behavior. Stored user allowances override defaults, host caps narrow them, and
per-primary overrides can only restrict the result. Lowered limits do not delete existing VMs.

Proxmox advertises `network-mode`. Its `defaultMode` accepts `relayed` or `direct`; Hyper-V
rejects `direct` with `unsupported-on-platform`. Capabilities include `defaultMode` and
`ownerMaySwitchMode` under `policy`. Old two-field network replacements remain valid.

`GET`/`PUT /vms/{name}/network` use the existing user settings authorization and VM gate.
PUT patches `{mode, address, gateway, dns}`; null mode follows the host default. Only admins
may write address, gateway or DNS fields, including null to clear them. Owners may write mode
when the host enables `ownerMaySwitchMode`; otherwise the response is `403 policy-denied`.
Fixed addresses require an IPv4 CIDR and IPv4 gateway together. DNS accepts up to eight IPv4
addresses. Fixed settings are used only in direct mode; empty DNS uses the node resolver.

Desired settings live in `network:<vm>` and the applied snapshot in `network-applied:<vm>`,
both stamped with the VM creation time. The snapshot keeps endpoints stable while changes
are pending, including host-default changes. Network settings apply only at a full Off-to-Start
transition; failure prevents startup and retains the desired settings. Inventory's `network`
object includes `mode`, `effectiveMode`, `address`, `pendingMode`, `pendingAddress`, `pending`,
and editable values and permissions. `pending` also signals cleared addresses and DNS-only
changes. Existing VMs without a snapshot remain relayed until their next cold start.

In direct mode `GET /vms/{name}/endpoint` returns the fixed address without its CIDR prefix,
or the guest-agent address, on port 22. It returns `409 no-address` when neither is known.
The VM's own token can read this route. `SshForwardPort` remains null. Host-target expose
returns HTTP 200 with a flat forward response containing `kind: "direct"` and a URL, without
allocating or persisting a forward. A mode switch removes old forwards at application time.
See [Proxmox networking](../docs/proxmox-host.md#5-relayed-or-direct) for guest refresh and LAN exposure.

`GET /host/capabilities` includes `nested: {available, default, selectable}`. On Proxmox,
availability reads the live `/sys/module/kvm_intel/parameters/nested` or `kvm_amd` parameter
(`Y` or `1`); Hyper-V assumes a host capable of nesting. A host configuration update turning
`nestedDefault` on while unavailable returns `409 unsupported-on-host`; a default already on,
including the built-in one, can be saved again unchanged.

An omitted `opts.nested` uses `virtualization.nestedDefault`, on unless the host config turns it
off; a host unable to nest still creates the VM without it. Explicit true requires the
user's nullable `allowNested` override, or `nestedSelectable` when null; admins always may
select it. A denied request returns `403 policy-denied`. Explicit false remains allowed.
Updating a user with `allowNested: null` restores inheritance; omitting the field preserves
the existing override. Host defaults apply independently of permission to select an override.

After policy checks, create disables unsupported options and reports explicitly enabled ones
in `ignoredOptions` (`automaticCheckpoints` on Proxmox, `nested` on a host unable to nest).
Creation still succeeds. Its response includes the effective `nested` value and
`nestedFromHostDefault`; operation-key replays preserve these fields. The remote install
client prints this result and one line per ignored option. `Auto-Install.ps1 -Nested true|false`
selects an override; omission uses the remote host default and retains the existing enabled
default for local Hyper-V installs.

## Capacity accounting

The capacity ledger stores pending and held RAM, CPU and storage reservations in SQLite
(migration 300). `GET /host/capacity` is admin-only and returns the frozen summary,
problems, reservations, unmanaged VMs and per-user usage. `/host/status` uses the same
summary; allowance usage in both SQLite and fake mode includes pending operations, retained disks, media
and saved-state storage, aggregated across all of an owner's primaries and children.
Unmanaged VMs reduce host capacity without acquiring a Construct owner.
Reporting (`refresh=false`) never starts an inventory process: it uses the last observed
epoch and current ledger rows. Before the first inventory it reports incomplete. An
explicit refresh, admission with an invalid/expired epoch, or the reconciliation tick
performs the inventory read. A reconciliation pass reads inventory once, regardless of
VM count; its individual database mutations never call the hypervisor.

The host administration Overview RAM card shows measured memory in use. Its stacked
bar separates memory resident in running VMs from the host's own usage, with physical
free RAM left empty. Proxmox supplies `memory.used` and each guest's `mem` sample;
Hyper-V supplies total minus free physical memory and each VM's assigned memory.
The host portion is the used total minus VM residency, bounded at zero. The panel
bounds segment widths if samples disagree and keeps the reported values in the text.

VM commitments appear as a separate number and turn hot above 100% of physical RAM.
This is the existing reserved plus unmanaged allocation total, including pending
starts and conservative holds awaiting reconciliation. It does not fill the usage bar.
The admission marker is total RAM minus headroom and appears only in `enforce` mode.
In `observe` mode the card says admission is not enforced. A thin swap bar appears
when Linux swap or Windows page files have a positive total and a known used value.
Windows sums all page files; a failed page-file query leaves swap unknown without
failing inventory.

Both `/host/status` and `/host/capacity` add `usedBytes`, `vmResidentBytes`,
`hostOwnBytes`, `committedBytes`, `admission`, and nullable `swap` to the RAM summary.
The existing RAM fields retain their admission meaning. Older services keep the
panel's legacy capacity display, and existing readers such as the Companion can
continue using the original fields. CPU and storage bars are unchanged.

RAM admission uses the lesser of the physical-free and committed-allocation bounds.
Both retain OS headroom. Memory promised to pending **or held** reservations but not yet
assigned by Hyper-V is subtracted from physical free RAM. Thus a restart's intermediate
Off and a partially allocated Starting VM cannot give the same bytes to another caller.
CPU aggregate budgets are optional. Storage reserves each disk's full virtual maximum,
parent/checkpoint chains, media/upload maxima and `RAM + 64 MiB` for saved state. Already
allocated file bytes are counted through physical free space; only the remaining growth
is subtracted again. Artifacts and paths are deduplicated within one inventory epoch.

`capacity.mode=observe` records a would-refuse decision as `capacity.observe` and retains
the reservations; `enforce` rejects an incomplete inventory or insufficient capacity.
Requests are never resized. A capacity decision carries `resource`, `scope`, `requested`,
`allowed` (`AllowedAmount` in Core), `available`, `reason` and `epoch`. Runtime capacity
is released only after observed Off/Saved/Absent. A failed start with Unknown state keeps
its hold; Saved keeps disks and saved-state storage. Cleanup callers may pass Absent for
a disk/media reservation only after confirming the **artifact** was removed, not merely
that the VM registration disappeared.

Stored `host_config.capacity` takes precedence over bootstrap mode. Configure it with
`PUT /host/config` using the complete section:

| Field | Default | Meaning |
|---|---|---|
| `mode` | `observe` for migrated hosts | Accounting only, or enforced admission. Fresh installers may explicitly select `enforce`. |
| `ramHeadroomBytes` | null | Null computes `max(1 GiB, physical RAM / 8)` on Proxmox and `max(4 GiB, physical RAM / 8)` on Hyper-V. A byte value overrides the default. |
| `storageHeadroomBytes` | 20 GiB | Headroom on each volume. |
| `cpuBudget` | null | Optional host active-vCPU budget. |
| `maxVcpusPerVm` | null | Optional per-VM CPU ceiling; backend hardware validation also applies. |
| `reconcileSeconds` | 60 | Startup reconciliation, then periodic passes; maximum cached inventory age. |
| `orphanReservationTimeoutSeconds` | 600 | Caller default for pending reservation deadlines. A live operation extends its reservations; elapsed time alone never proves release is safe. |

User RAM/storage/CPU budgets resolve stored user values against `userDefaults` and
`userCaps` in the **same transaction** as reservations. Null leaves the aggregate
unlimited by user policy; host and volume bounds still apply. Per-primary overrides
restrict delegation/count/lifetime/sharing as defined in the frozen contract and do not
provide a way around resource budgets.

Reconciliation reads all hypervisor VMs without VM/ledger gates, then tries each VM gate
without waiting, re-reads its state, and compares the persisted power-generation/job fence
inside the ledger transaction. Live operations are left alone. Orphan runtime reservations
are promoted on active/unknown evidence or released after a terminal observation and
the deadline; orphan storage requires present/absent/unreadable artifact evidence. Service
restart retains the table. Unreadable evidence keeps liabilities charged and fails closed
in enforce mode. The primary ISO catalog is physically accounted for by volume free space;
its in-flight build maximum remains the contract's explicit limitation.

Integration boundary for the capacity branch: `SqliteCapacityLedger.BeginAsync` takes
the one ledger gate and refreshes inventory before opening its IMMEDIATE transaction.
`BeginMutationAsync` skips inventory I/O and refuses `ReserveInTransaction`; use it for
mutations that cannot reserve, including reconciliation.
The returned `Transaction` exposes `Connection`, `Sql`, `ReserveInTransaction`,
`ConfirmInTransaction`, `ReleaseInTransaction` and explicit `Commit`; dispose without
commit rolls back every participating write. The integrator-owned `SqliteAdmissionStore`
must use this transaction for the whole `AdmissionPlan`/`MutateAsync` and must never call
standalone ledger methods from inside it. VM/media gates precede the ledger gate.
Before reserving a start, hold the VM operation gate and read the driver state. When it
confirms Off, release stale **held runtime** rows for that VM with
`ReleaseInTransaction(ids, Off)` before `ReserveInTransaction` in the same admission
transaction (or run the gate-protected per-VM reconciliation first). Do not sweep live
pending rows or infer Off from a timeout. This prevents an external stop followed quickly
by start from producing a stale-hold conflict in enforce mode or a duplicate hold in
observe mode.

Primary create/power/job call sites, child start intents/lease completion and abandoned
create-row/media cleanup remain integrator-owned. Those hooks must call `ReconcileAsync`
after power/job completion. This branch does not rewrite the existing provisioning flow
or claim that those later call sites already enforce capacity.

Pass-through/physical disks currently report `passthrough-disk-unavailable` and make
inventory incomplete. This is a deliberate conservative backend limitation, not a
transient failure: **enforce mode is unavailable on hosts with such an attachment**.
Observe mode remains usable. The initial adapter cannot prove the physical disk's
exclusion from all host volumes, so it does not guess zero growth. Supporting those
attachments requires an explicit physical-disk/volume mapping and a later field test.

The Windows adapter uses `IProcessRunner` argv and stdin artifact metadata. Its inventory
PowerShell is read-only and parsed/tested under Linux pwsh. No Hyper-V, LocalSystem or
Windows PowerShell 5.1 execution of this implementation has been performed.

## Persistence

One SQLite file, hand-written SQL and no ORM. `SqliteMigrationRunner` applies additive feature
migrations and records each version in `schema_migrations`; the base schema is created if missing.
Core tables include `users`, `tokens`, `vms`, `activity`, `forwards`, `audit`, `jobs`, with host
configuration, allowances, overrides and cascades added by M100. Name columns are `COLLATE NOCASE`, because identities
(`DOMAIN\user`) and VM names are compared case-insensitively everywhere else too.

- **Only hashes are stored.** A persistence test reads the raw database file and asserts that neither
  an API token nor a VM token appears in it, while their SHA-256 hashes do.
- **Quota enforcement is a transaction.** `IVmRepository.AddAsync(vm, maxVms, …)` checks the name,
  checks the owner's count and inserts inside one `IMMEDIATE` transaction, so concurrent
  `POST /vms` calls cannot both pass a check that was true a moment earlier.
- **Jobs are durable, their secrets are not.** `InProcessJobEngine` runs jobs in this process and
  writes every state change through `IJobStore`, all on one per-job chain so that a progress write
  still in flight can never land after — and undo — the terminal snapshot; the terminal write is
  awaited before anyone is told the job finished, and a store failure is reported on the job instead
  of being swallowed. SSE subscribers are per-process by nature. At startup a job left
  `Queued`/`Running` by a crash is marked failed ("interrupted by a service restart"), because it
  cannot be resumed. A one-time secret is never written, so a restart loses it.
- **Port forwards are durable too** (`IForwardStore` → `forwards` table), because forward state is
  host-side state by design: it has to outlive both the user's PC and the service process. The per-VM
  SSH port stays on the VM record, which is its canonical home, and is written there *before* the host
  rule is created — so a crash can leave a stored allocation with no rule (which reconciliation
  repairs) but never a live rule that no stored allocation accounts for and that a later VM could be
  handed as well. `IPortForwardManager.ReconcileAsync`, called at startup, rebuilds the process view
  from both stores: it reserves every allocated port in its range and re-materializes the host's rules.
- **Per-VM state transitions are serialized.** Allocating the SSH port, adding a forward and tearing
  all forwards down take the same per-VM gate in the forward manager, and adding re-checks inside that
  gate that the VM still exists and is not being deleted.

## How the platform plugs in

Every platform-specific concern is one interface in `Constructd.Core/Abstractions`, registered in
exactly one place — `Composition/ServiceComposition.cs`, which has two independent axes: persistence
(SQLite or memory) and platform (fakes, Windows or Proxmox).

| Interface | Implementation |
|---|---|
| `IHypervisorDriver` | `HyperVDriver`: `powershell.exe` running the repo's own `drivers/Load-ConstructDriver.ps1` contract (`docs/drivers.md`). With `Backend = proxmox`: `ProxmoxDriver` (`Constructd.Proxmox`), `qm`/`pvesh` on the node — see *The Proxmox platform*. |
| `IVmNestedDriver` | Hyper-V reads/sets `ExposeVirtualizationExtensions` through the shared PowerShell driver; Proxmox reads the configured CPU model and uses `qm set --cpu` with `CpuType` or `CpuTypeWithoutNesting`. |
| `IIsoBuilder` (consume) | By `Iso:Mode`: `OnDemandIsoBuilder` (default — reuses media or builds it on demand) or `WslIsoBuilder` (builds one ISO per VM through `wsl.exe`). See *ISO build strategies*. |
| `IIsoMediaBuilder` (produce) | `NativeIsoBuilder` for `Native` and `Prebuilt`; `WslIsoBuilder` only for explicit `PerVm`. Driven by on-demand VM jobs and `admin iso build`. |
| `IIsoCatalog` | `FileIsoCatalog`: versioned ISOs, sidecars and the `current.pointer` in `Iso:CacheDir`. Any build strategy publishes into it. |
| `IPortForwardManager` | `NetshPortForwardManager`: `netsh interface portproxy` rules over `IForwardStore`, reconciled at startup and periodically, plus connection counting from the host TCP table for the idle signal. |
| `IProcessRunner` | `ProcessRunner`: `System.Diagnostics.Process` with an `ArgumentList`. The only way this service starts anything. |
| `ITcpTableReader` | `IpHlpApiTcpTableReader`: `GetExtendedTcpTable` (`TCP_TABLE_OWNER_PID_ALL`). |
| `IUserStore`, `IVmRepository`, `ITokenService`, `IAuditLog`, `IJobStore`, `IForwardStore` | `Constructd.Sqlite`. |
| Negotiate | `builder.AddNegotiate()` inside the `OperatingSystem.IsWindows()` guard in `Auth/AuthenticationSetup.cs`. |
| Windows service | `builder.Host.UseWindowsService()` in `Program.cs`, under the same guard. |

Nothing above those interfaces knows about Hyper-V, PowerShell, netsh or Windows: B6b added them
without changing an endpoint, a policy, a job or an API test.

## What the Windows implementations actually run

Every command line below is asserted argument-by-argument by a test against a recording process
runner, which is why they can be written down here with confidence.

**Nothing is ever a command string.** Arguments are passed as an argv array (`ProcessStartInfo.ArgumentList`),
no shell is involved, and every value that reaches a child — VM name, port, path, switch name, seed
user — is validated first (`Internal/ArgumentGuard`). VM names must satisfy the shared instance-name rule
(`VmNameValidator`: 1–63 lowercase letters, digits or hyphens, starting and ending with a letter or
digit; the `construct-` prefix is reserved — the same rule the extension and the PowerShell readers
apply); paths must be absolute on a drive letter; ports must be 1–65535; nothing
may contain a control character.

### Hyper-V driver

Every operation is one process:

```
powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand <base64 UTF-16LE>
```

`-EncodedCommand` means the script is a single opaque argv element, so quoting is a non-issue at the
process boundary. Inside the script, values are single-quoted PowerShell literals (which expand
nothing) with `'` doubled. Every script has the same shape:

```powershell
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$result = $null
try {
    $constructLib = 'C:\Construct\lib\AgentVm.Common.ps1'
    if (-not (Test-Path -LiteralPath $constructLib)) { throw "Construct lib not found: $constructLib" }
    . $constructLib
    $constructLoader = 'C:\Construct\drivers\Load-ConstructDriver.ps1'
    if (-not (Test-Path -LiteralPath $constructLoader)) { throw "Construct driver loader not found: $constructLoader" }
    . $constructLoader -Backend 'hyperv-local'
    <the operation, into $result>
    $envelope = [ordered]@{ ok = $true; value = $result }
} catch {
    $envelope = [ordered]@{ ok = $false; error = [string]$_.Exception.Message }
}
ConvertTo-Json $envelope -Compress -Depth 6
```

The service therefore **shares one implementation with the local install** rather than reimplementing
Hyper-V against raw cmdlets — the point of the B4 driver extraction. A fix to the driver reaches the
service without being ported, and a backend added to the loader is reachable by changing a backend id.
The shared lib is dot-sourced first because `Remove-ConstructVm` routes to its `Remove-AgentVm`
(disk-chain handling, checkpoint-merge wait), exactly as `docs/drivers.md` §2 requires.

| Interface method | The operation in the script |
|---|---|
| `CreateVmAsync` | `$descriptor = @{}` with `Name`, `ProcessorCount`, `MemoryGB`, `DiskGB`, `SwitchName`, `VhdPath`†, `IsoPath`†, `Nested`, `AutomaticCheckpoints` → `New-ConstructVm -Descriptor $descriptor` → `Start-ConstructVm -Name '<vm>'` |
| `RemoveVmAsync` | `Remove-ConstructVm -Name '<vm>'` |
| `StartAsync` | `Start-ConstructVm -Name '<vm>'` |
| `StopAsync` | `Stop-ConstructVm -Name '<vm>' -Force` |
| `SaveAsync` | `Save-ConstructVm -Name '<vm>'` |
| `GetStateAsync` | `$result = [string](Get-ConstructVmState -Name '<vm>')` |
| `GetEndpointAsync` | `$endpoint = Get-ConstructVmEndpoint -Name '<vm>'` → `@{ SshHost = …; SshPort = … }` |
| `WaitReachableAsync` | `$result = [bool](Wait-ConstructVmReachable -Name '<vm>' -TimeoutSeconds <n>)` |
| `DetachInstallMediaAsync` | `Detach-ConstructInstallMedia -Name '<vm>'` |
| `Capabilities` | `Get-ConstructDriverCapabilities`, read once and cached |

† `VhdPath` is emitted only when `Constructd:VmStorageRoot` is set (`<root>\<vm>.vhdx`); `IsoPath` only
when the job has built one. Leaving `VmStorageRoot` empty is not a gap — it hands the decision to the
driver, which uses Hyper-V's own default folder, so a service-created VM lands where a locally created
one does.

Two details worth knowing:

- **Starting is a separate call on purpose.** `docs/drivers.md` §3.3: `New-ConstructVm` creates and
  configures but leaves the VM off, so the caller owns when the unattended install begins.
- **`-Force` on stop.** The service runs under the SCM with `-NonInteractive`, where a confirmation
  prompt is a hang rather than a question.

**Progress.** The driver's own `Write-Step`/`Write-Ok` lines are forwarded to the job (and so to the SSE
stream) as they arrive — including `Wait-ConstructVmReachable`'s "not reachable yet" ticks during a
half-hour wait. The result JSON is the last stdout line, so progress is reported one line behind: the
most recent line is withheld until another arrives, which is what stops the envelope being reported as
progress.

**States** map exactly onto `VmState`: `running`, `off`, `paused`, `saved`, `absent`, and everything
else — a transient `Starting`, an unreadable Hyper-V — to `unknown`. `unknown` means "can't tell" and
is never read as "not installed".

**Capabilities** carry the console as a *kind*, not a flag (`ConsoleKind.None | VmConnect | Url` plus a
URL for the last): a client has to launch VMConnect, open a browser, or offer nothing, and those are
three different actions. `hyperv-local` reports `vmconnect`. A failed capability probe is **not**
cached and reports nothing supported — promising `Suspend` while the driver is unreachable would let
the API accept a save it cannot perform.

**Errors.** A non-zero exit, a timeout, output that is not the envelope, or `ok: false` all raise
`HypervisorOperationException`, whose message is composed here — *"The Hyper-V driver failed during
'create-vm' for VM 'work-vm'."*

**No child output is ever logged.** Not the stderr, not the last stdout line, not the driver's own
error text. PowerShell error text routinely carries a script path, a whole command line, or the values
a cmdlet was called with, and this service's rule is that dependency text is not repeated verbatim
anywhere — the log included (see *Auditing* above). What an operator gets instead is the operation, the
VM, and *how* it failed in the service's own words ("powershell.exe exited with 1", "timed out after 30
minutes", "the last output line was not the expected JSON envelope"), and, for the whole run, the
driver's own progress lines, which are streamed to the job as they happen. The same rule applies to the
ISO build and to netsh.

### ISO build strategies

Building install media is a **pluggable strategy**, because where it can be built
differs per host.

| `Iso:Mode` | Where media is built | Status |
|---|---|---|
| `Prebuilt` *(default)* | native producer on demand, with catalog reuse; compatibility name | **now** |
| `PerVm` | by the **service**, through `wsl.exe`, one ISO per VM | works wherever the service identity can run WSL |
| `Native` | standalone self-contained .NET tool, generic media in the catalog | **Windows installer default**; [details](../docs/native-iso.md) |
| `InGuest` | inside an existing Construct VM over SSH (xorriso is already there), result copied back — this is how the system will **self-update its install media** and fetch new source ISOs | planned |
| `HypervisorHost` | natively on the hypervisor host (xorriso on a Proxmox node) — the regular autoinstall path once Hyper-V is not the only backend | planned |

The Windows host installer selects `Native`: `admin iso build` produces generic media with
`NativeIsoBuilder`; `OnDemandIsoBuilder` reuses it or builds missing/requested media. `Prebuilt` remains
the configuration API default for existing deployments and also uses the native producer.
`PerVm` explicitly retains the WSL strategy. `InGuest` and `HypervisorHost` are still refused.

The seam is two narrow interfaces plus one catalog, and they are what a new strategy plugs into:

- **`IIsoBuilder`** — the *consuming* side. `VmJobs` calls `BuildAsync(vmName, seedUser, seedPassword, …)`
  and does not know which strategy answers. `OnDemandIsoBuilder` selects catalog media or
  invokes the producer for missing media or a redownload request.
- **`IIsoMediaBuilder`** — the *producing* side: generic media at a caller-chosen path, plus what went
  into it (source ISO + SHA-256, bootstrap key fingerprint, build-script SHA-256).
- **`IIsoCatalog`** — versioned files, sidecars, the current pointer, prune. Any strategy publishes here.

`admin iso build` is a thin driver over "a media builder + the catalog", so a future strategy needs no
CLI change. Builders never reference each other, and neither `IHypervisorDriver` nor the PowerShell
driver contract knows anything about ISO formats or KVP — a driver receives an `IsoPath` from the job
and nothing more.

**Generic media, hypervisor-supplied identity.** Media built for the catalog bakes in no hostname: the
seed carries the placeholder `construct-seed`, and the guest adopts its real name at first boot from a
pluggable **identity source** (`Iso:HostnameSource` → the script's `VM_HOSTNAME_SOURCE`):

| Source | How | Status |
|---|---|---|
| `hyperv-kvp` | `hv_kvp_daemon`'s pool file `/var/lib/hyperv/.kvp_pool_3`, key `VirtualMachineName` (512-byte key / 2048-byte value records) | now |
| `cloud-init-metadata` | Proxmox / NoCloud / ConfigDrive, where the hypervisor supplies per-VM identity natively | planned |

That is not cosmetic: the driver contract resolves a VM as `<vm name>.mshome.net`, and the Default
Switch's DNS publishes the **guest's own hostname**. A first-boot oneshot unit
(`construct-hostname.service`) reads the source, validates the name as a DNS label, sets it, fixes
`/etc/hosts`, renews the DHCP lease so DNS learns it, writes a marker and disables itself. Adding a
source is one `case` in that script. `bin/provision.sh` is the belt-and-braces backstop: a guest still
called `construct-seed` is renamed to `CONSTRUCT_INSTANCE_NAME`.

### The ISO catalog

In `Iso:CacheDir`:

```
construct-autoinstall-20260902T141530Z.iso        the media
construct-autoinstall-20260902T141530Z.iso.json   {builtAt, sourceIso, sourceSha256, seedUser,
                                                   bootstrapKeyFingerprint, hostnameSource, scriptSha256}
current.pointer                                    the file name of the current one
```

Plain files, so an administrator can read and repair them with the service stopped — which is exactly
when it matters. Two rules come from Hyper-V rather than from taste:

- **Media is never overwritten in place.** An attached ISO is held open by Hyper-V, and a VM may be
  installing from it right now. Every build writes a *new* versioned file; the pointer is then swapped
  by writing `current.pointer.tmp` and renaming it over the old one (atomic on NTFS).
- **`prune` skips what it cannot delete** and says why, instead of failing.

The pointer must name a plain `construct-autoinstall-*.iso` file: a value with a path in it is refused
rather than followed, because the pointer decides what the service hands to Hyper-V.

`OnDemandIsoBuilder` rebuilds media with a missing sidecar, changed seed user or hostname
source, or a known bootstrap-key mismatch. A failed replacement leaves the previous
published media intact.

### Native ISO build

The host installer resolves `.construct-tools/iso/Construct.Iso.exe` from a local source
checkout/SDK or the pinned, checksum-verified GitHub release. `Iso:NativeBuilderPath` can
override that path. `NativeIsoBuilder` calls it with `--request-stdin`; credentials and native
Windows paths travel as JSON on stdin, never shell arguments. The catalog's legacy
`BuildScriptSha256` field records the executable SHA-256 for native media. Download caching,
source verification, serialization, output checks and progress redaction are shared with
the retained shell strategy in `IsoBuilderBase`.

See [native ISO builds](../docs/native-iso.md) for release management and local testing.

### WSL ISO build (explicit legacy `PerVm` strategy)

```
# per VM (Iso:Mode = PerVm)                    # generic media (admin iso build)
wsl.exe [-d <WslDistro>] -u root -- env \      wsl.exe [-d <WslDistro>] -u root -- env \
    VM_USER=<Iso:SeedUser> \                       VM_USER=<Iso:SeedUser> \
    VM_PASS=<generated, never stored> \            VM_PASS=<generated, never stored> \
    VM_HOST=<vm name, lowercased> \                VM_HOSTNAME_SOURCE=<Iso:HostnameSource> \
    SOURCE_ID=<Iso:SourceId> \                     SOURCE_ID=<Iso:SourceId> \
    BOOTSTRAP_PUBKEY_FILE=/mnt/c/… \               BOOTSTRAP_PUBKEY_FILE=/mnt/c/… \
    bash /mnt/c/…/.build-autoinstall.lf.sh \       bash /mnt/c/…/.build-autoinstall.lf.sh \
         /mnt/c/…/<source>.iso \                        /mnt/c/…/<source>.iso \
         /mnt/c/…/iso/<vm>-autoinstall.iso              /mnt/c/…/iso/construct-autoinstall-<utc>.iso
```

One environment variable is the whole difference: a baked-in hostname, or an identity source. Both go
through the same code path below.

This mirrors `Auto-Install.ps1` step for step, because that path is proven and because the guest
payload has to be identical in every mode (plan §4.1):

- **The LF-normalized copy.** `bin/build-autoinstall-iso.sh` is copied to `bin/.build-autoinstall.lf.sh`
  with `\r` stripped (UTF-8, no BOM) and *that* is run, then deleted. A CRLF script — or an inline
  here-string through PowerShell → `wsl.exe` → bash — mangles quoting and breaks constructs like `trap`.
- **The path mapping is done in-process** (`C:\x` → `/mnt/c/x`) rather than by calling `wslpath`, for
  the reason recorded in `Auto-Install.ps1`: backslashes do not survive the trip, so `wslpath` would be
  handed `C:Usersmex.iso`.
- **The identity is env in front of `bash`**, each element its own argv entry — no shell quoting anywhere.
- **The source ISO** is `Iso:SourcePath` if set (used as-is, never deleted), otherwise `Iso:SourceUrl`
  downloaded **once** into `Iso:CacheDir` (to `<name>.part`, then renamed, so an interrupted download is
  never mistaken for a complete one) and reused by every later build. Size must be > 0; `Iso:Sha256`, when
  set, is verified on every use. With neither set, the current 24.04 live-server image named by the release
  directory's `SHA256SUMS` is downloaded the same way and checked against that list.
- **The output ISO is per VM** (`<vm>-autoinstall.iso`) in `PerVm` mode, because the guest hostname is
  baked into the seed; generic media is written to the versioned path the catalog chose.
- **Builds are serialized** with a `SemaphoreSlim(1)`: the LF copy is one shared file, and one xorriso
  repack of a multi-gigabyte image at a time is what the host can usefully do anyway.

The seed password is a secret. It is generated per VM, never persisted, and never logged: progress
lines and the failure detail are both passed through a redactor before they exist anywhere, and
`IsoBuildException`'s message is only *"Building the autoinstall ISO for VM 'work-vm' failed."* (A
media build carries its reason in the message instead — it is raised by `admin iso build`, at an
administrator's console, and the reason is composed here, never taken from the build's output.)
(It is still visible in the host's own process list while `wsl.exe` runs — the `VM_PASS=` env contract
of `build-autoinstall-iso.sh` is what `Auto-Install.ps1` has always used, and changing it would change
the guest payload. It buys an attacker a seed credential that the client's provisioning run replaces.)

### netsh port forwards

```
netsh.exe interface portproxy add v4tov4 listenaddress=<ListenAddress> listenport=<public> \
                                        connectaddress=<VM IPv4> connectport=<vm port>
netsh.exe interface portproxy delete v4tov4 listenaddress=<ListenAddress> listenport=<public>
netsh.exe interface portproxy show v4tov4
```

The VM's IPv4 is resolved from the driver's endpoint host at apply time (`Dns.GetHostAddresses`, IPv4
first; a literal needs no lookup) rather than stored — a VM on the Default Switch gets its address from
Hyper-V's NAT DHCP, and that changes.

- **SSH forward**: `connectport` is the VM's own SSH port from the driver endpoint, not a hardcoded 22.
- **Host-target forwards**: `connectport` is the requested guest port.
- **Client-target forwards are only recorded** — they are opened on the user's PC by the extension, so
  materializing them here would be exactly the LAN exposure the client target exists to avoid (§4.6).
- The public port is written to durable state **before** the rule is created, so a crash between the two
  leaves an allocation with no rule (which reconciliation repairs) and never a live rule that no
  allocation accounts for. A forward whose rule cannot be created is rolled back out of the store, so
  there is never a forward a user can see and nothing can reach.
- Deletes are best effort: a rule that is already gone, or a netsh that refuses, must not stop a VM from
  being deleted.
- **The two ranges must not overlap**, and the service refuses to start if they do (the installer
  refuses earlier, on the same rule). `SshForwardPorts` and `AppForwardPorts` are allocated by two
  independent allocators, so a shared port looks free to both: each would hand it out, and the second
  netsh rule would silently replace the first — one VM's SSH forward pointing at another VM's dev
  server. Adjacent ranges (`2201-2299` / `2300-2999`) are fine, which is the default.

**Firewall.** netsh portproxy only redirects; it does not open anything. The installer creates three
inbound TCP rules — the API port, the SSH forward range, the app forward range — so the ranges are open
as ranges rather than a rule appearing and disappearing per VM. Narrow their scope (`-RemoteAddress`) if
LAN-wide is too broad for the network the host sits on.

### Reconciliation semantics

`ReconcileAsync` runs at startup (`Bootstrap`), every 30 seconds by default
(`ForwardReconciliationService`), and on demand (`constructd admin forwards reconcile`).
The periodic pass retries when startup preceded guest networking and follows later DHCP changes,
including restarts outside Construct. It does not depend on idle evaluation or host wake-lock settings.
Unchanged rules are left alone. Failures during a periodic pass are logged safely and retried on the
next tick; they do not stop the API. The initial pass still reserves persisted port allocations before
accepting requests.

Reconciliation and forward mutations share one gate: a pass cannot resurrect a concurrently removed
forward or overwrite a reused public port. Each VM address is resolved once per pass (including an
unavailable result), keeping its SSH and app forwards consistent and avoiding a Hyper-V process per
forward.
netsh rules survive reboots and the store survives restarts, but they drift apart — so:

1. Read the host's rules (`show v4tov4`). The parser reads **rows by shape**, not by column header:
   four whitespace-separated tokens that are address, port, address, port. netsh is localized (a German
   host prints "Lauschen auf ipv4:" / "Adresse Port"), and reconciliation must not quietly do nothing
   there. `*` reads as `0.0.0.0`; IPv6 rows and anything else are skipped.
2. Walk the store: every VM's `SshForwardPort` and every forward's `PublicPort` is **re-reserved**,
   which is what stops a new VM being handed a port that is already in use. The reservation goes to
   whichever allocator's range *covers* the port, which is not always the allocator that handed it out
   — an admin who moves the SSH range off a port an existing VM still holds leaves that port sitting in
   the app range, and the app allocator has to know it is occupied or the next host forward is handed
   the very port that live rule uses. (The two ranges are disjoint, so exactly one allocator can claim
   any given port.)

   Whether a stored port is **re-materialized** is decided against **its own** range — the SSH range
   for a VM's SSH forward, the app range for a host forward — never the union of the two. A port
   outside its own range (an allocation from before an admin narrowed or moved the range) is
   grandfathered: logged, then left completely alone, with no netsh call either way. "This service only
   touches rules inside its configured ranges" has to hold for the rules it would *add* just as much as
   for the ones it would delete.
3. For each expected forward, use the VM's current address and:
   - no rule on that port → **add** it;
   - a rule with a different `connectaddress`/`connectport` → **delete and add** (netsh has no update);
   - a matching rule → leave it alone.
4. Delete rules that are **on our listen address and inside our configured ranges** but that the store
   knows nothing about — a VM removed while the service was down. Rules outside the ranges, or on another
   listen address, are never touched: the host may have port proxies that are none of this service's
   business.

A VM whose address cannot be resolved right now is skipped for step 3 but still counts as *known* in
step 4, so a DNS blip can never delete a working forward. `ReconcileAsync` returns how many rules it
repaired. If the rule list cannot be read at all it throws, and the service does not start: reconciling
against an unknown host state is worse than refusing.

**A deletion that netsh refuses fails reconciliation** rather than being counted. Deleting is best
effort when a VM is being *torn down* — a rule that may not even exist any more must not block a VM
from being removed — but in reconciliation the deletion *is* the repair: a rule the sweep could not
remove is inside our range, accounted for by nothing, and still forwarding on the LAN, so reporting the
host as reconciled would be a false all-clear. The same holds for the delete half of a re-point, where
carrying on would add a rule on top of one still aimed at the VM's old address.

**Connection counting** (the idle signal, plan §4.7) reads the host TCP table through
`GetExtendedTcpTable` and counts `Established` rows whose *local* port is one of the VM's public ports —
its SSH forward plus every host forward. Only established rows count: the portproxy listener is always
`Listen`, and a closed session lingers in `TimeWait` for minutes, so counting either would mean a VM is
never idle. A client tunnel rides the VM's SSH connection, so it is seen on the SSH forward (§4.6).

## The external-endpoint platform

`Constructd:Backend = external` manages VMs that already exist and answer SSH; the service runs on
any OS, without Hyper-V, Proxmox or `--fake` (`Composition/ExternalComposition.cs`). Each VM is
listed in configuration:

```json
"Constructd": { "Backend": "external",
  "External": { "Vms": { "rig": { "SshHost": "192.0.2.10", "SshPort": 22, "User": "construct" } } } }
```

`POST /vms` with a listed name registers it (no install media; the job waits for SSH, allocates the
relayed SSH port and issues the VM token as usual); `DELETE /vms/{name}` unregisters it and leaves the
machine alone. A name that is not listed fails the creation job with `external-vm-not-configured`.
Power routes (`/power`, `/lifecycle`) answer `409 unsupported-on-host`; the state is `running` while
SSH accepts connections and `unknown` otherwise. Forwards are the in-process TCP relays of the Proxmox
platform. Children, media, consoles, host updates, CPU/RAM/nested changes and the capacity inventory
are unsupported, and `apiFeatures` says so. Adding a VM to the list needs a restart.

## The Proxmox platform

`Constructd:Backend = proxmox` composes the service for a Proxmox VE node it runs ON (as root, so
`qm` and `pvesh` work). The API, the stores, the jobs, the idle policy and the clients are the
ones above; only the platform seams change (`Composition/ProxmoxComposition.cs`):

| Interface | Implementation |
|---|---|
| `IHypervisorDriver`, `IVmCpuDriver`, `IVmMemoryDriver`, `IVmNestedDriver` | `ProxmoxDriver`: `qm create` cloning the cached Ubuntu cloud image (`--scsi0 <storage>:0,import-from=<image>`) with a cloud-init drive and `--cicustom user=<seed>`, then `qm disk resize` and `qm start`; `qm shutdown --forceStop 1`, `qm suspend --todisk 1`, `qm destroy --purge 1 --destroy-unreferenced-disks 1`; state from `pvesh get …/status/current` (`lock: suspended` → saved), the endpoint from the guest agent's `network-get-interfaces`. Nested settings select `CpuType` or `CpuTypeWithoutNesting` on create and `qm set --cpu`. VMs are found by NAME in `pvesh get /cluster/resources --type vm` on every call; `absent` only from a successfully read list. |
| `IIsoBuilder` | `CloudInitSeedBuilder`: one root-only cloud-config per VM in the snippets directory (hostname, seed user with a locked password and passwordless sudo, the bootstrap key, `qemu-guest-agent`); returns its volume id in the `IsoPath` slot; removed with the VM. |
| `IGuestNetworkConfigurator` | `ProxmoxDriver`: Off-only `qm set --ipconfig0` with fixed IPv4/gateway or DHCP, a nameserver override or deletion, and `qm cloudinit update`. Other real platforms reject this operation. |
| `IPortForwardManager` | `TcpRelayPortForwardManager`: the same ranges, store-first ordering, per-VM gate and reconciliation as the netsh manager, materialized as in-process TCP listeners that resolve the guest's current address (cached 60 s) when a connection arrives. `CountActiveConnectionsAsync` is the listeners' own live count, so no TCP-table reader is needed. |
| `IHypervisorInventory` | `ProxmoxInventory`: node CPUs/RAM, one volume per active storage, every QEMU VM's configured CPUs/RAM/disk, and presence evidence for `disk:` reservations by VM name (placement is decided before Proxmox assigns the numeric id). |
| `IChildVmDriver`, `IChildVmStorage`, `IChildVmCreationOwnership` | `ProxmoxChildVmPlatform`: Q35/OVMF children, fixed RAM, Secure Boot, TPM, two optical slots, Off-only hardware/media changes and graceful shutdown. Name/tag/UUID ownership and a durable volume journal protect rollback and deletion. Inventory resolves child UUIDs and guest/EFI/TPM disks. |
| `IUpdaterLauncher` | `SystemdUpdaterLauncher`: starts the verified Bash/Python updater through `systemd-run --unit construct-host-update-<id> --collect`. Its separate cgroup survives `constructd` stopping. The Maintenance tab offers self-update; logs are `/var/lib/constructd/updates/updater.log` and `journalctl -u construct-host-update-<id>`. |
| `IConsoleTransport`, `IInteractiveConsole` | `ProxmoxConsoleTransport`: bounded native PNG screenshots and keyboard/mouse events through local QMP, with input on stdin. `ProxmoxInteractiveConsole`: one session-bound TCP listener bridged to `qm vncproxy` through binary pipes, with a random password in `LC_PVE_TICKET`. The Construct gateway uses VNC without a Proxmox login; expiry/removal kills the proxy and reconcile reaps revoked or completed sessions. |
| `IGuestAddressProvider` | `ProxmoxGuestAddressProvider`: one snapshot of QEMU guest-agent reports, host-configured adapters, bridge subnets and neighbours. Reports remain unverified. |
| `IIsoCatalog`, `IHostPowerGuard` | `UnsupportedIsoCatalog`, `NullHostPowerGuard`. Primary provisioning uses the cloud image; the node does not sleep. Child media has its separate working catalog. |

`ReleaseInfo.ApiFeatures` advertises `children`, `media`, `console` and `network`.
The installer registers `Proxmox:MediaStorage` and configures the ISO root. Child feature
differences, conservative thin-storage accounting, console constraints and human field checks
are documented in [child VMs on Proxmox](../docs/child-vms.md#on-a-proxmox-host).

Startup validation: `ScriptsDir` must hold `bin/provision.sh`, `Iso:BootstrapPublicKeyPath` must
exist, and `Proxmox:ImageVolume` must be an `import` volume id. Negotiate is not registered off
Windows, so clients enrol with `-ServiceAuth token`. Installer: `service/host/install-construct-host.sh`;
user guide: `docs/proxmox-host.md`. Tests: `tests/Constructd.Tests/Proxmox/` (argv-level driver
tests over `RecordingProcessRunner`, the seed's exact text, the relay over real loopback sockets,
and the SQLite-backed composition through `WebApplicationFactory`).

## Admin CLI

The same executable, with `admin` as the first argument, is a command-line mode that works the stores
directly — no HTTP, no authentication, no listener, no jobs:

```powershell
constructd admin users add DOMAIN\alice --role Admin --max-vms 10
constructd admin users add DOMAIN\alice --role User --max-vms 2 --no-host-forwards
constructd admin users add DOMAIN\bob --role User --max-vms 1 --https-forwards
constructd admin users remove DOMAIN\alice
constructd admin users list [--json]
constructd admin tokens issue DOMAIN\alice --label laptop [--json]
constructd admin tokens revoke-all DOMAIN\alice
constructd admin forwards reconcile
constructd admin host status [--json]
constructd admin https status [--json]
constructd admin https import --cert fullchain.pem --key privkey.pem   # or --pfx <file> [--password-file <file>]
constructd admin https remove
constructd admin iso build [--force] [--json]
constructd admin iso status [--json]
constructd admin iso prune [--json]
```

**`admin host status`** prints how this host advertises its VMs: `PublicHost`, the configured
`PublicHostPattern` (or that there is none), the name an example VM would be advertised as, the
wildcard DNS record the pattern needs, and the two forward ranges. It is the quickest way to tell
whether the wildcard is actually in play before hunting for a broken URL.

**`admin iso …` publishes install media for `Native` and `Prebuilt` modes**. The
installer's ISO step is exactly `admin iso build`, using the native producer.

- **`build`** resolves the source ISO (downloading and verifying it once when `Iso:SourceUrl` is set),
  generates a seed password it then discards, builds **generic** media through the configured strategy,
  writes the sidecar and swaps the pointer. It is **idempotent**: without `--force` it reports the media
  that is already published instead of spending twenty minutes rebuilding it, which is what makes
  re-running the installer cheap. `--force` is for a new Ubuntu release or a rotated bootstrap key. The
  last line is always `ISO: <path>` — the installer parses that.
- **`status`** prints what is published and what went into it, and exits **3** when nothing usable is
  there, so the installer and a health check can branch on "this host cannot create VMs".
- **`prune`** deletes superseded media and its sidecars, skipping (and naming) any ISO a VM still has
  attached — Hyper-V holds the handle.

It exists because the first admin has to be created before anybody can authenticate, and because an
operator standing at the host needs a way in when the API will not start or Negotiate is misconfigured.
The gate is the host itself: it reads the service's own configuration and opens its database, so being
able to run it already means having the privileges on the machine that owning the service implies. Its
actions are audited like any other (`actor = admin-cli`).

`--role` defaults to `User` and `--max-vms` to `0` ("may not create VMs") — the safe reading of a name
typed without thinking. `--role` is matched against the role *names*, so `--role 7` is a usage error
rather than a user whose role nothing in the service knows how to authorize. An unknown option, or an
argument a verb does not take, is likewise a usage error rather than something silently ignored: a
quota that did not take is worse than a refusal.

`tokens issue` prints the plaintext **once**; only its hash is stored, and it never reaches the log or
the audit trail. `--json` puts a machine-readable object on stdout and errors on stderr, which is what
the installer consumes.

| Exit code | Meaning |
|---|---|
| `0` | Success |
| `1` | The command was understood but failed (a store error, netsh, the wrong OS) |
| `2` | Usage error |
| `3` | No such user |
| `4` | Already exists, or still owns VMs |

`users remove` refuses while the user still owns VMs (their VMs would be left with an owner that does
not exist) and revokes their tokens with them. `forwards reconcile` needs the Windows platform and says
so plainly when it is not there, rather than reporting "0 repaired".

## Installing on a host

`service/host/Install-ConstructHost.ps1` (PowerShell 5.1, self-elevating, idempotent, `-WhatIf` on
everything that changes the machine):

```powershell
dotnet publish service\src\Constructd.Api -c Release -r win-x64 --self-contained true -o C:\Construct\service\publish

.\service\host\Install-ConstructHost.ps1 `
    -ScriptsDir C:\Construct `
    -PublishDir C:\Construct\service\publish `
    -PublicHost buildbox.example.local `
    -IsoSourceUrl https://releases.ubuntu.com/24.04/ubuntu-24.04.3-live-server-amd64.iso
```

In order: self-elevate → validate the inputs (including that the two port ranges do not overlap) → the
service root and data directory under `ProgramData` → **lock down everything the service executes or
trusts** → prerequisites (Hyper-V via the repo's own `Ensure-HyperV`, the OpenSSH client; no .NET runtime is needed when published
self-contained) → the TLS certificate → firewall rules → **the host's sleep timeouts** (reported, and
switched off on request) → `appsettings.Production.json` next to the
executable → **the autoinstall ISO, built with the native .NET tool** (`admin iso build`) →
**the first admin and an API token, through the admin CLI, before the service
starts** (so nothing contends for the SQLite file and the host is reachable the moment it comes up) →
register the service as LocalSystem, with SCM restarts after 5 s, 15 s and 60 s on failure → start it →
print the enrollment details.

The ACL step comes **before** everything else on purpose: the ISO the service hands to Hyper-V and the
database it authorizes against are both written into the service root, so the root has to be protected
before anything is placed in it.

`-IsoBuildOnly` runs *only* the ISO step on an existing install and exits — no ACLs, no certificate, no
settings, no re-registration; `-SkipIsoBuild` leaves the host without media on purpose (the summary
says so, and creating a VM then fails with the command that fixes it).

Run it again after publishing a new build: it updates binaries, settings and the service in place.

| Parameter | Default | Meaning |
|---|---|---|
| `-ScriptsDir` | *(required)* | The installer's own scripts (`lib\`, `config\`, `service\host\`): the host package's `scripts\` or a checkout. The service needs nothing from it. |
| `-PublishDir` | *(required)* | Where the published executable is. |
| `-ListenUrl` | `https://0.0.0.0:7462` | The port from this URL is the one opened in the firewall. |
| `-PublicHost` | `$env:COMPUTERNAME` | What clients dial and the certificate is bound to. |
| `-DataDir` | `C:\ProgramData\Construct\service` | Database + ISO cache. |
| `-SshPortRange` / `-AppPortRange` | `2201-2299` / `2300-2999` | Forward ranges; also the firewall rules. |
| `-CertThumbprint` | – | Use an existing certificate instead of creating one. |
| `-ServiceName` | `constructd` | Windows service name. |
| `-SwitchName` | `Default Switch` | Hyper-V switch for new VMs. |
| `-WslDistro` | `Ubuntu` | **Your** distro the ISO build runs in. |
| `-ListenAddress` | `0.0.0.0` | `listenaddress=` of the portproxy rules. |
| `-IsoSourcePath` / `-IsoSourceUrl` / `-IsoSha256` | – | The Ubuntu ISO to remaster. |
| `-AdminUser` / `-AdminMaxVms` | current user / `10` | The first admin. |
| `-SkipPrereqs` | off | Skip the Hyper-V/OpenSSH checks (a re-run on a host you already prepared). |
| `-SkipAclHardening` | off | Do not lock the three paths down (see below). |
| `-SkipIsoBuild` | off | Install the native tool but defer media creation until the first VM request. |
| `-IsoBuildOnly` | off | (Re)build the ISO on an existing install and change nothing else — a new Ubuntu release, a rotated bootstrap key. |
| `-RotateAdminToken` | off | Issue a fresh token even when the admin already exists. |
| `-KeepHostAwake` | *(ask)* | Set this host's AC sleep, hibernate and unattended-sleep timeouts to *never*. Not given: an interactive run asks, an unattended one (no console input, or `-WhatIf`) leaves the power plan alone. |
| `-SkipPowerSettings` | off | Do not read or change the power plan at all — no report, no prompt. |
| `-NoStart` | off | Register the service but do not start it. |
| `-Solo` | off | This PC's own engine; see *Solo install* below. |
| `-TokenFile` | – | With `-Solo` (required): where the admin token is written, readable by `-AdminUser` only. |
| `-BootstrapKeyPath` | – | With `-Solo`: the old client's `keys\bootstrap_ed25519`, taken over with its `.pub`; otherwise a pair is generated once. |
| `-Channel` | – | The update channel of the device that installs the engine (`stable`, `nightly` or an https manifest URL), written as `Constructd:HostAdmin:Updates:Channel`: the engine's channel until its `updates` settings are saved. The device agent passes its own, and a later change of the device's channel follows to the engine with one `PUT /host/config`. |
| `-ResultFile` | – | Unattended (the device agent's run): nothing is asked, and the outcome goes to this file as `{result, message}`: `done`, `failed` with the reason in one line, or `restart` (exit 3) when Windows must restart to turn on Hyper-V. Nothing restarts by itself; run it again afterwards. Without it the installer asks as before, the restart prompt included. |

### Solo install

`-Solo` is what the client installer runs, with its one elevation, on a PC whose only host is itself
(design 5.3). It differs from a shared host in five places:

- **Who reaches it.** The service listens on the API port as usual, but the installer opens one firewall
  rule only, `Construct constructd guests` (rebound at startup and within 30 seconds of adapter replacement): inbound TCP on the API port on `vEthernet (<switch>)`, the
  Default Switch's host interface. This PC reaches it over loopback and its VMs over the switch; the LAN
  does not. No rule is created for the forward ranges. For pairing a second device the device agent
  switches LAN access on (`PUT /api/v1/host/lan-access {"enabled":true}`), which adds one more rule,
  `ConstructEngineLan`, for the private profile. The uninstaller removes both.
- **Its name.** `-PublicHost` becomes `<computer>.mshome.net`, the PC's name on the Default Switch, which
  follows the switch's address across reboots. The certificate is bound to it and the VMs' service URL
  uses it.
- **Who signs in.** `-AdminUser` defaults to the user who started the installer (captured before the
  elevation). Their admin token goes into `-TokenFile` as JSON (`url` = `https://127.0.0.1:<port>`,
  `user`, `token`, `certificateSha256`), created with an ACL that names that user alone. Kerberos is off
  (`Negotiate:Enabled=false`).
- **The bootstrap key** lives in `<DataDir>\keys`, owned by LocalSystem.
- **The PC's power plan** is not read or changed, and the service does not hold the PC awake while its
  VM runs (`Power:KeepHostAwake=false`), as the old local install did not.

The device agent runs it hidden, with `-ResultFile`, and its output in `engine-install.log` in the agent's
folder (`agent/README.md`, `POST /api/engines/local/setup`).

A VM the old client made on this PC is adopted without being rebuilt:
`constructd admin vms adopt-local <name> --owner <user> --settings <.construct-settings.json>
[--instance-state <instances\name.json>] --ssh-key <the client's key for root>`, or the job
`POST /api/v1/vms/{name}/adopt` with the files' content. The engine reads CPU, memory and disk from
Hyper-V, stores the old client's settings as the VM's desired state, checks that the guest's firmware id
is this VM's, and switches the guest to the engine with `bin/adopt-host.py`; the VM keeps running.

**The certificate's identity is the one value that has to leave the machine** — clients pin it at
enrollment — so the installer prints it prominently at the end, next to the admin token. A
self-signed certificate is created once and **reused** on later runs: a fresh one per install would
break every client's pin.

> ⚠ **Known mismatch: the printed value is not the value clients compare.** The installer prints
> `X509Certificate2.Thumbprint`, which is the **SHA-1** thumbprint (40 hex characters) — the right
> value for `Constructd:CertThumbprint`, which selects the certificate from `LocalMachine\My`. But
> the clients pin the **SHA-256** fingerprint (`Get-ConstructCertificateFingerprint` in
> `lib/AgentVm.Remote.ps1`, 64 hex characters shown as colon-separated pairs), which is what the
> enrollment prompt displays. Publishing the printed thumbprint therefore gives users something they
> cannot compare with what they see. Until the installer prints both, compute the SHA-256 form on the
> host and publish **that**:
>
> ```powershell
> $cert = Get-ChildItem Cert:\LocalMachine\My | Where-Object Thumbprint -eq '<the printed value>'
> ([BitConverter]::ToString(
>     [Security.Cryptography.SHA256]::Create().ComputeHash($cert.RawData))) -replace '-', ':'
> ```

The service runs as **LocalSystem**. It drives Hyper-V and netsh, neither of which a restricted service
account can do here without further setup — which is also why nothing in this service builds a command
string.

**Windows ISO builds use the native tool.** The installer resolves a self-contained executable,
then runs `<PublishDir>\Constructd.Api.exe admin iso build` to publish generic media into
the catalog. No distro or package installation is involved. The shell strategy is retained
for explicit legacy use and future Linux/Proxmox hosting.

Two consequences the installer handles explicitly:

**Everything the service executes or trusts is locked down before the service is ever registered.**
LocalSystem *executes* what it finds in `-PublishDir` and `-ScriptsDir` (the published exe, the
PowerShell driver, the ISO builder executable), so write access to either is equivalent to running code as
LocalSystem; the **service root** (the parent of `-DataDir`) holds the authorization database — users,
token hashes, the VM registry, the audit trail — plus the ISO catalog, whose media is what every new VM
installs itself from. On a host several people can log into, an unprivileged user who can pre-create or
modify any of them owns the service.

A DACL on the leaf directory alone does not achieve that, because three things sit outside it: the
directories *above* it, the entries already *inside* it, and links pointing elsewhere. So for each of
the service root, `-PublishDir` and `-ScriptsDir` the installer:

- walks the **whole ancestor chain** and refuses a **reparse point** anywhere along it (the ACL would
  apply to the link while the service reads through it to a target somebody else owns), a path under a
  **user profile root**, and any ancestor on which an untrusted SID holds `DELETE`,
  `FILE_DELETE_CHILD`, `WRITE_DAC` or `WRITE_OWNER` — those beat any ACL set on the child, since a
  parent you can delete children in lets an attacker swap the hardened directory for their own.
  Creating *new* entries in a parent is deliberately allowed: that is exactly what `C:\ProgramData`
  grants `Users` on a stock Windows. **Inherit-only (`(IO)`) ACEs are not judged either** — they grant
  nothing on the object that carries them, they are a template stamped onto children as those are
  created. Stock Windows puts `CREATOR OWNER:(OI)(CI)(IO)(F)` on `C:\ProgramData`, so treating it as a
  finding would refuse the *default* `-DataDir` on every clean host; and any directory the installer
  creates under it has its DACL replaced outright anyway;
- replaces the DACL with an explicit one and turns inheritance off — `-PublishDir`/`-ScriptsDir` get
  SYSTEM and Administrators full control plus `Users` read-and-execute, the service root gets SYSTEM
  and Administrators and nobody else — by **well-known SID**, so it is right on a non-English host,
  and sets Administrators as the owner so an administrator can always repair it later;
- **recursively strips every existing descendant's own DACL** so it inherits that policy. A file an
  attacker pre-created with inheritance disabled — `Constructd.Api.exe`, `Load-ConstructDriver.ps1`,
  `constructd.db` — would otherwise keep its attacker-writable ACL through a `Set-Acl` on the parent;
- re-reads the **whole tree** afterwards and fails if anything outside that policy can still write.

The **service root**, not `-DataDir`, is the hardened unit: the database and the ISO catalog both live
under it, so one protected tree covers both and no untrusted directory sits between them. The catalog
belongs in it as much as the database does — the media it holds is what every new VM installs itself
from, and the pointer decides which file that is.

The decision itself — "which of these ACEs are dangerous" — is a pure function over ACEs as plain data
(`Get-ConstructUnsafeAce`), which is what lets the tests exercise an attacker-writable parent and a
protected child carrying an explicit untrusted ACE on a machine that has no Windows ACLs at all.

`-SkipAclHardening` turns it off for a host where you manage those ACLs yourself; the installer then
prints what you are taking responsibility for.

**No configurable value is ever concatenated into a script, and nothing crosses a privilege boundary
through a file the caller can still rewrite.** The installer runs code in one more privileged context —
the self-elevated copy of itself — and there a parameter carrying a quote, a semicolon or a newline
would otherwise become another statement running elevated. So values never appear in generated script
text: they are serialized to JSON and **splatted** back on the other side. A distro name containing a
space stays one argument; an apostrophe cannot end a literal. The only thing interpolated into the
generated script is a path the installer itself produced.

The payload is embedded in the encoded command itself, as inert base64. A file would have to sit in the
*unelevated* caller's own writable `%TEMP%`, and the elevated copy reads it only after the UAC prompt is
answered — so another process running as the same user can watch for the file and swap its contents in
that window, choosing the `-ScriptsDir` that then executes as LocalSystem or adding
`-SkipAclHardening`. A GUID name prevents guessing the name in advance, not noticing it appear.
`-EncodedCommand` is part of the elevated process's command line, which the caller cannot alter once
`Start-Process` has been called. Everything else the installer runs — the ISO tool, the admin CLI — is
invoked with an argument **list** in its own (already elevated) context, so no quoting decision exists
to get wrong.

`Uninstall-ConstructHost.ps1` carries the same transport, and needs it more: it is the script with
`-RemoveData` on it, so a value able to inject an argument after UAC turns a harmless uninstall into an
irreversible one against a path of somebody else's choosing. (`-ArgumentList` is not an escape here —
PowerShell flattens it back into a single command-line string.)

**The ISO step runs as you, and fails closed.** After writing `appsettings.Production.json` (which the
CLI reads for the cache directory and the source ISO) and before registering the service, the installer
runs `admin iso build` and stops the install if it fails, showing what the build printed — an exit code
alone says nothing about why the native ISO tool or a download failed. The build is idempotent, so
re-running the installer costs nothing; `-SkipIsoBuild` defers it (and the summary then says VM
creation will fail until it is built), and `-IsoBuildOnly` runs *only* this step on an existing install
— no ACLs, no certificate, no settings, no re-registration, so it cannot disturb a host that is serving
VMs. A running install keeps the ISO it has attached: the pointer swap is what makes the new media
current.

**The host's own sleep timeouts are reported, and changed only when you say so.** The service holds a
power availability request while VMs run (*Keeping the host awake*), but that covers only the window
in which it is running, and a host expected never to sleep should say so in its power plan too. The
installer therefore prints the active scheme's AC and DC values for `STANDBYIDLE`, `HIBERNATEIDLE` and
the hidden unattended-sleep timeout (`7bc4a2f9-…`) — so the numbers are in the install log either way
— and then: `-KeepHostAwake` sets the three **AC** values to `0` (*never*), `-KeepHostAwake:$false`
leaves them, and with neither an interactive run asks while an unattended one (no console input, or
`-WhatIf`) leaves the machine alone. `-SkipPowerSettings` skips the whole step. It is idempotent: a
value that is already `0` is not written again, and the battery (DC) values are never touched.

**Whether it may ask is decided before the self-elevation, not after.** The elevated copy is started
with `Start-Process` and gets a brand new console: it cannot see that the caller's input was
redirected, that the caller was started `-NonInteractive` (where `Read-Host` *throws* rather than
returning a default), or that there is no interactive session at all. So the unelevated copy makes
that call on its own session — `Test-ConstructPromptAllowed`, a pure function over the four facts —
and, when the answer is "unattended", carries `-KeepHostAwake:$false` in the elevation payload with
the rest of the parameters. Without that, every automated install would stop at, or fail on, a prompt
nobody can answer.

Everything is addressed **by GUID** and read out of the hex indices, never by matching what powercfg
prints: every label it prints is localized, and a text match would report "never" on a German host
that sleeps in half an hour. A host that has no `powercfg`, or refuses the write, produces a warning
and not a failed install — the power plan is a comfort setting.

**Re-running is safe and adds no credentials.** "The admin already exists" is not the same as "the admin
is an admin": the installer reads the account back and fails if its role is not `Admin`, rather than
reporting success on a host that has no admin at all. And a re-run issues **no new token** unless
`-RotateAdminToken` is passed — otherwise every reinstall would leave another permanent credential
behind.

`service/host/Uninstall-ConstructHost.ps1` is the companion: it stops and deletes the service and
removes the firewall rules. Its `-RemovePortProxies` pass reads netsh's rows with the same
shape-based rule the service's own parser uses (four tokens that are address, port, address, port,
with `*` normalized to `0.0.0.0`) and checks netsh's exit codes, so it cannot report "removed 0" on a
host that prints the wildcard listen address while leaving every rule behind. Three things it leaves alone unless asked — the data directory
(`-RemoveData`; it is the record of who had what, and a reinstall expects to find it), the port-proxy
rules (`-RemovePortProxies`), and the certificate (`-RemoveCertificate`). It never talks to Hyper-V:
deleting a colleague's VM is not an uninstall step.

## Tests

`dotnet test service/Constructd.sln` — 1,183 tests at stage 5 on Linux,
all runnable on Linux; Windows-specific behavior is exercised with recording runners and
PowerShell fixtures, not a live Hyper-V service.

- **Core unit tests**: port allocation (lowest-free, no double allocation, release, exhaustion,
  reservation, concurrency), token hashing (format pinned to a known SHA-256 vector, fixed-time
  comparison), VM name validation, ownership and quota rules, the idle decision matrix including the
  grace-window cases (stale heartbeat, never-reported VM, timeout shorter than the grace), cap
  clamping, the idle engine against the fake driver, the console-capability mapping, the pure
  connection counter (only `Established` rows on the VM's own ports count), and the host power
  guard — the pure rule (only `Running` VMs count), the reconciler following VMs as they start,
  save, stop and are deleted without ever asking the platform twice, `Power:KeepHostAwake=false`
  never taking a request at all, a failed acquire being retried rather than remembered as held,
  concurrent callers never double-acquiring, dispose releasing what is still held, and dispose still
  closing the platform handle when the release itself throws.
- **Scheduler tests**: the two responsibilities on the one loop are switched independently — a tick
  with idle evaluation off still reconciles the power request and a tick with the power request off
  still evaluates idle policy (both driven through `TickAsync`, so nothing waits on a timer), the
  startup reconcile happens before the first tick, and the composition root registers the loop when
  **either** setting is on and not at all when neither is.
- **Job engine tests**: a store that holds a progress write until completion starts, proving the
  terminal snapshot is what the store ends up with; a store that holds the *terminal* write, proving
  that no terminal state, no state event and no one-time token is observable before it lands; a store
  failure surfacing on the job (as a type, not a message); a job from before a restart still being
  readable and streamable; cancellation.
- **Persistence tests**: every store against a real SQLite file that is then reopened ("restart"),
  the quota transaction, job recovery after a restart, no plaintext secret anywhere in the file,
  forwards (and their ports) surviving a restart with reconciliation re-materializing the host rules
  and no port colliding afterwards, a client ack surviving a restart with the same link, a pre-ack
  `forwards` table gaining the five ack columns on open without losing a row (and idempotently on the
  next open), an SSH allocation that is durable before its host rule exists (so a
  crash right after it cannot hand the port out twice), a dependency failure whose message contains a
  sentinel secret appearing nowhere in job state, the SSE stream, the audit trail or the file, plus the
  whole API driven over HTTP against SQLite.
- **API integration tests** (`WebApplicationFactory<Program>`): the exact route inventory, the
  invariant that no route is reachable without authorization, the invariant that every mutating route
  is auditable, 401/403 behaviour per scheme, the complete VM-token scope matrix, the admin surface,
  quota enforcement, the creation job including its SSE stream, rollback (removal of the partially
  created VM, independent cleanup steps when the forward manager throws, and releasing the reservation
  when the job cannot be queued at all), the delete fence (a VM token cannot slip a forward past an
  accepted deletion, and power/policy/heartbeat answer 409 while it runs), the one-time token (handed out once in `result.vmToken`,
  absent from the stored job, absent on replay), forwards (client vs host, per-user host gating,
  VM-token scoping, caps, port exhaustion), the ack relay (the auth matrix — owner and admin yes, the
  VM's own token and another user `403`, anonymous `401` — the link shapes, re-acking, `404` for an
  unknown or another VM's id, `409` for a host target and for a VM being deleted, invalid payloads,
  control characters stripped from the label and the message, and the audit entry), concurrency
  (quota and forward caps under simultaneous requests), idle policy with cap clamping, the heartbeat,
  and audit entries for successes, validation failures, refusals, malformed bodies and a throwing
  hypervisor.
- **Expose-CLI contract tests**: `bin/construct-expose.sh`'s own lenient, `jq`-optional parser,
  re-implemented in C# and run against the real serialized bytes of `GET /vms/{name}/forwards` — so
  the flatness of a forward object, the meaning of `url`/`status`/`localPort`/`hostLabel`/`message`
  and the fields `--list`/`--close` match on are pinned by a test rather than by convention.
- **Secret-hygiene tests**: a dependency exception carrying a sentinel secret, raised in the request
  path, in a background job, in the idle engine, in the forward manager, and in token validation (where
  the sentinel is the presented plaintext token) — asserted absent from the response body, the audit
  trail, job state, the SSE stream and every captured log entry, while the service's own error messages
  still come through in full.
- **Windows platform tests**, all against a recording process runner, so the command lines are pinned
  on a machine with no Hyper-V, no WSL and no netsh:
  - *Hyper-V driver*: the exact `powershell.exe` argv and the **decoded script** for every operation
    (the dot-source of the loader and the shared lib, the backend id, the contract function and its
    arguments, and the absence of any raw Hyper-V cmdlet); the descriptor the create script builds,
    including `VhdPath` being omitted when no storage root is configured; the create-then-start order;
    every state of the contract enum mapped, with an unmapped one landing on `unknown` and never
    `absent`; the endpoint; an expired wait reported as "not reachable" rather than as a failure; the
    capability probe cached on success, retried and reporting nothing on failure, and mapping the console
    kind; progress forwarding the driver's own lines but never the result envelope; and the error paths
    (non-zero exit, timeout, non-JSON output, `ok: false`) all yielding a safe message while the detail
    stays on the exception and the log.
  - *Injection*: a VM name that is not a DNS label, a control character in a configured value, and a
    newline in the seed password are all refused **before** any process is started; a quote in a
    configured switch name is escaped rather than closing the PowerShell string.
  - *ISO build*: the exact `wsl.exe` argv for **both** halves of the seam — per-VM (`VM_HOST=`) and
    generic media (`VM_HOSTNAME_SOURCE=`, and no `VM_HOST` at all) — including the WSL path mapping and
    the env contract; no `-d` when no distro is configured; the LF normalization of the script copy and
    its removal; the source ISO used as-is when configured, downloaded once and reused otherwise,
    rejected when truncated or when the checksum does not match; a build that reports success but
    produces no ISO failing anyway; progress that never repeats the seed password; a per-VM build
    hashing nothing it does not have to; and builds actually serializing.
  - *ISO catalog and strategies*: the versioned name reserved rather than merely computed (two
    allocations in the same second, and a name that already exists, never collide); the sidecar written
    before the pointer and the pointer swapped through a temporary file; media never overwritten in
    place; a pointer that names a missing file or anything outside the catalog ignored; prune keeping
    the current entry and skipping an ISO a VM still holds open; the pre-built strategy handing back the
    current media, ignoring the VM name and the seed password, refusing media with no readable sidecar,
    and warning when the host's bootstrap key no longer matches the one in the sidecar; and the mode →
    strategy wiring, with every planned mode refused by name.
  - *`admin iso`*: build/status/prune through the real catalog over a fake file system — the versioned
    file name, the `ISO: <path>` last line the installer parses, idempotence without `--force`, a failed
    or empty build leaving the previous media current, the audit entry, `status` exiting 3 when nothing
    usable is published, and prune's in-use skip.
  - *Port forwards*: the exact add/delete argv for the SSH forward and for host forwards; the configurable
    listen address; the durable-before-live ordering; a client forward never touching the host; a forward
    whose rule fails being rolled back and its port freed; a netsh that refuses to delete not blocking a
    removal; the full reconciliation matrix (add missing, leave correct alone, re-point after an address
    change, delete an unknown rule in our range, never touch one outside the ranges or on another listen
    address, keep a live rule when the VM cannot be resolved, grandfather a stored SSH port or host
    forward that now falls outside the configured ranges without any netsh call, re-reserve allocated
    ports, materialize stored host forwards); a grandfathered port not being re-issued by the *other*
    allocator; overlapping ranges refused at startup and adjacent ones accepted; a netsh whose output
    cannot be read failing rather than reporting success; a refused delete failing reconciliation
    instead of counting as repaired, while teardown stays best effort; and connection counting across
    the SSH forward and the host forwards.
  - *Log hygiene*: a sentinel in a child's stdout and stderr driven through every failure shape of all
    three implementations — non-zero exit, timeout, malformed output, a driver-reported error, a failed
    delete — asserted absent from every captured log entry, while the composed reason ("get-state",
    "netsh add exited with 1") is present.
  - *netsh parser fixtures*: the English and German layouts, headers/separators/blank lines, ragged
    spacing and CRLF, the `*` wildcard, and IPv6 or nonsense rows being skipped.
  - *Process runner* (against POSIX binaries, skipped on Windows): arguments reaching the child verbatim
    with no word splitting, command substitution or globbing; stdin written and closed; stdout streamed
    line by line; stderr captured separately; a child that outlives its timeout killed and reported as
    timed out; and the caller's cancellation staying a cancellation.
- **Admin CLI tests**: every verb against in-memory stores — the user created with the right role and
  quota, the safe defaults, host forwards deniable, a conflict rather than an overwrite, bad options as
  usage errors that create nothing, a numeric `--role` refused rather than parsed, trailing arguments on
  every verb that takes none refused rather than ignored, removal revoking tokens and refusing while VMs
  are owned, a token that validates once and never appears in the audit trail, revoke-all invalidating
  it, `forwards reconcile` reporting the missing platform, and the exit codes.
- **Host sleep settings** (part of the installer suite): the same `powercfg /q` block in English and
  in German parses to the *same* numbers — nothing keys off a localized label, only off the hex
  indices, of which the **last two** are the current AC and DC values (the minimum, maximum and
  increment lines above them have the identical shape); a dump with no indices yields nothing rather
  than a wrong number; the three settings travel as GUIDs, the hidden unattended-sleep one included;
  and the report and the setter are driven against a **mocked** powercfg — every row queried by GUID
  against the active scheme, a refused query reported as *unavailable*, `/setacvalueindex … 0` written
  only for a timeout that is not already *never*, the DC (battery) values never touched, `-WhatIf`
  writing nothing, and a refused write warning instead of failing the install. The unattended
  decision is covered too: every spelling of `-NonInteractive` recognised (and `-NoProfile`,
  `-NoExit`, `-NoLogo` not mistaken for it), each of the four unattended facts refusing the prompt on
  its own, and — structurally — the decision being resolved and put into the elevation payload
  *before* anything is started elevated, from a copy of `$PSBoundParameters` rather than the live one.
- **Host installer tests** (`service/tests/host-installer.test.ps1` — 359 assertions, run by
  `dotnet test` through `HostInstallerTests` wherever `pwsh` exists): both scripts parse with zero
  errors and use no syntax PowerShell 5.1 lacks; every documented parameter exists with its documented
  type and default, and the three new switches are opt-in; the uninstaller's defaults match the
  installer's; `SupportsShouldProcess` is declared and the changes are guarded, including in the helper
  functions (a plain function would not get `-WhatIf`); the pure helpers — port-range parsing, listen-URL
  parsing, the ACL policy and the uninstaller's portproxy row parser — accept and reject the right
  things, with the ACL policy asserted to be SID-based, to give `Users` read-and-execute on code and
  nothing at all on data, and the row parser asserted against the English and German headers, the
  separator, an IPv6 row, an out-of-range port and the `*` wildcard; every settings key the installer
  writes is one the service actually binds; the paths are hardened and the admin is created before the
  service is registered; an existing account's role is verified rather than assumed; a token is issued
  only on creation or on `-RotateAdminToken`; the settings are written before the ISO is built and the
  ISO before the service is registered, the build goes through the admin CLI as an argument list and
  fails closed with what it printed, `-SkipIsoBuild`/`-IsoBuildOnly` do what they say, and **no trace of
  the old "run WSL as LocalSystem" path remains** (no task runner, no scheduled task, no distro
  export/import) — a leftover would fail every install; and a missing OpenSSH client is installed rather
  than warned about. The value transport is
  driven with everything a parameter could carry — spaces, apostrophes, quotes, semicolons, newlines,
  control characters, subexpressions, backticks — asserting for **both** scripts that the value never
  appears as source in a generated script, that it still decodes back byte for byte on the privileged
  side, that an injected `-RemoveData` stays data rather than becoming a switch, and structurally that
  the elevated copy reads its parameters from no file at all and that neither script stages anything in
  the caller's `%TEMP%`. Inherit-only ACEs are covered both ways: a stock `CREATOR OWNER:(IO)` on
  `ProgramData` does not refuse the default `-DataDir`, and the same ACE without `(IO)` still does.

## Open points for the follow-up batches

- `Job` carries an `Owner` and `IJobEngine.SubmitAsync` takes it — not in the plan's sketch, but job
  authorization cannot be derived from the VM record: a delete job outlives it, and a create job hands
  out a secret.
- The idle engine's per-VM "last active" watermark is in-process: a restart restarts the idle window
  rather than idling VMs out on history it cannot see. Persisting it alongside the VM row is a small
  follow-up if that matters.
- `client`-target forwards are relayed through the ack route (B8). The service still does not *push*
  them: the extension polls `GET /forwards` every 10 s while a window has that instance active. A
  long-poll or an SSE stream would cut the latency and the chatter; the poll is what B8 shipped
  because it needs nothing new on either side.
- The `url` on a forward is advisory (`http://<publicHost>:<port>/` for a host target, the client's
  reported link for a client target). `PublicHostPattern` supplies implemented per-VM host names;
  DNS and certificates remain the administrator's responsibility.
- Quota semantics: `maxVms` is a plain cap and `0` means "may not create VMs"; "unlimited" has to be
  expressed as a large number.
- Schema evolution now uses the additive feature migration runner and `schema_migrations`.
  M100 backfills existing VMs as primaries with legacy credentials. Breaking migrations remain
  outside this delivery; per-feature ranges and compatibility rules are in the host-admin contract.
- The legacy driver console **kind** (`vmconnect`, a URL, none) remains separate from the service's
  bounded screenshot/keyboard/mouse capability model. `/host/capabilities`,
  `/vms/{name}/capabilities` and `/vms/{name}/console/*` expose the latter; interactive video is
  still unsupported for remote Hyper-V.
- Plan §4.4 has the service create its **own internal NAT switch** at install. `Constructd:SwitchName`
  is the seam for that and defaults to Hyper-V's `Default Switch`, which is what a host with nothing
  else configured has; the installer does not create a switch yet.
- The host updater replaces the service and its matching host scripts after its first manual
  rollout. It intentionally does not update the user's PC-side Construct installation or the
  separately pinned ISO builder release.
- No **wake-on-SSH**: a connection to a saved VM's forward is not detected, so a saved VM is resumed by
  a user action rather than by dialing it (recorded as a stretch goal in plan §4.7).
- The seed password is visible in the host's own process list for the duration of the ISO build. It is
  the `VM_PASS=` env contract of `bin/build-autoinstall-iso.sh`, which the local installer has always
  used; changing it would change the guest payload, and what it buys is a seed credential the client's
  provisioning run replaces.

### On-demand native media and remote redownload

`Native` and the compatibility `Prebuilt` mode now use the native producer during VM
creation when no media is published. `POST /api/v1/vms` accepts
`opts.redownload: true` to force a fresh fetch from the host-configured `Iso:SourceUrl`
and a new patch before creating the VM. Normal creates reuse catalog media.
The source checksum is verified before replacing the cached download; builds publish
new versioned files so other installations retain their mounted media.
`-SkipIsoBuild` on the host installer installs the tool but defers media creation.
See [native ISO builds](../docs/native-iso.md) for upgrade and source configuration.

## Child-VM media registry

Child media uses its own M200 SQLite registry and private media directory. It never
calls the primary Construct ISO catalog, downloader, patcher, or provisioner.
`Constructd:HostAdmin:Media:RootDir` selects the directory (default
`C:\ProgramData\Construct\service\media`). This is the existing stage-1 option
for the contract's `Media:RootDir`; fake mode uses a disposable directory. Real
host deployment must grant only the service identity, SYSTEM and administrators
access to this directory, including auxiliary answer-file media. The updater pair
owns installer hardening; this branch does not edit the installer.

The `/api/v1/media` routes accept enrolled users and upgraded primary tokens.
Owners see their media; administrators can inspect all owners. A shared-child
consumer can read only the attached item's `id`, `name`, `role` and `sizeBytes`.
There is no media-content download route. Full metadata omits host paths; checksums
and source metadata for auxiliary ISOs stay behind owner/admin access.

- `POST /media/acquire` accepts `url`, `role`, optional `name`,
  `expectedSha256`, `dedicatedTo` and `operationKey`, returning a `media-acquire`
  job and media id. HTTP requires a checksum and the `media.allowHttp` policy.
  The transport refuses credentials, proxies, cookies, private/reserved addresses,
  private connected peers, TLS downgrades and more than five redirects. DNS is
  validated at each hop and the connection uses a validated IP directly. Query
  strings and fragments are removed from persisted source URLs; progress includes
  host names and byte counts only. URL admission conservatively reserves the full
  item limit until completion; it does not make a header probe before admission.
- `POST /media/uploads` accepts `name`, `role`, `sizeBytes` and the optional
  checksum, dedicated VM and operation key. It returns `uploadId`, `mediaId`,
  `chunkSizeBytes`, `chunkCount`, `expiresAt` and received indexes. Send exact-size
  octet-stream chunks with Content-Length to
  `PUT /media/uploads/{id}/chunks/{index}`. `GET /media/uploads/{id}` returns
  received and missing indexes for resumption. Re-sending an index overwrites it.
- `POST /media/uploads/{id}/complete` freezes writes, hashes the file, verifies
  the expected checksum (when supplied), and checks the ISO primary descriptor
  when no checksum was supplied. Completion returns 201, subsequent completion
  returns 200, and verification above 2 GiB uses a `media-verify` job (202).
  Aborting through `DELETE /media/uploads/{id}` wins over an in-flight hash.
- `GET /media`, `GET /media/{id}`, `GET /media/{id}/references` and
  `DELETE /media/{id}` expose registry status and retention. Any VM reference
  prevents deletion, including an administrator's cross-owner attachment. Storage
  is charged once to the media owner. Reference removal is a backend primitive:
  child jobs must confirm detachment/removal before calling it.
- Admin `POST /media/cleanup` and the daily cleanup job expire open uploads,
  retry deletion, collect eligible failed/unreferenced items, and remove managed
  orphan files older than one hour. Ready-item collection is opt-in through
  `media.unreferencedTtlHours`. Dedicated items whose VM still exists are retained
  unless deletion was explicitly requested. Failed deletion stays visible and
  retains its reservation until both `.part` and `.iso` are confirmed absent.
  Startup recovery fails interrupted transfers/completions and cleans their files;
  open, unexpired uploads with a partial file remain resumable.

Media policy is stored in the `media` host-config section: default limits are
16 GiB per item, 20 active items per owner, 8 MiB chunks, a 24-hour upload TTL,
180-minute acquisition timeout and a 120-second read-idle timeout. Size overflow,
checksum mismatch, incomplete uploads, in-use media and URL refusals use coded
RFC 7807 responses. Every mutation is audited without source queries, media
contents or host paths. Upload begin and acquisition accept the operation-key
header (which overrides the body key) and use the shared atomic admission seam.

Integration boundary: this media branch supplies `SqliteMediaStore.InsertInTransaction`
overloads for media, uploads and references, and consumes `IAdmissionStore`,
`ICapacityLedger` and `IPersistedJobRunner`. Production now uses the integrated
SQLite admission transaction and persisted job runner. Linux tests exercise the
real media routes with both SQLite and in-memory admission, and with the in-memory
admission/capacity stores, a recording persisted runner, simulated DNS/connections,
and both SQLite and in-memory media stores. No new Hyper-V or Windows execution
is claimed here.

Installer hook supplied to the updater pair (Windows PowerShell 5.1 syntax):
set `$mediaRootDir = Join-Path $DataDir 'media'`, include it in the existing
ShouldProcess-controlled directory-creation loop, and add
`@{ Path = $mediaRootDir; Kind = 'Data'; Name = 'child media registry' }` to the
existing sorted `$hardening` entries. Add
`HostAdmin = [ordered]@{ Media = [ordered]@{ RootDir = $mediaRootDir } }` under
`$settings.Constructd`, merging any other HostAdmin sections. The existing
`Set-ConstructPathAcl` supplies the SYSTEM/Administrators-only ACL and ancestor
checks. Upgrades must preserve an already-configured media root and its contents.

Cleanup jobs return `{ removed: [ids], retained: [{ id, reason }] }`. Reasons include
`busy`, `held-open`, `referenced`, `dedicated` and `not-eligible`; each media-gate
wait is limited to one second so an active download cannot block the whole sweep.
A user's held-file deletion retries only that item. Inline verification continues
when its HTTP client disconnects; clients can poll completion safely. Unsupported
admission/job backends return `unsupported-capability`, and a failed job start
marks the media failed immediately, releasing storage only after confirming files
are absent. Chunk routes set their request-body limit from the accepted upload's
chunk size (the host-config validator permits 1–64 MiB). Chunks are audited to
satisfy this delivery's explicit requirement to audit every mutation.

Child-deletion integration must check that dedicated media belongs to the child's
owner (or was selected by an administrator): a `dedicatedTo` name can refer to a
future VM and is not proof of ownership. The integrator also owns the shared
JobReader authorization and `/jobs/{id}/cancel` routes; this branch records job
initiators and honors runner cancellation without editing those shared routes.

### Stage 2 child VM driver and jobs

`POST /api/v1/vms/{parent}/children` accepts optional `cpus`, explicit `ramMb`, `diskGb`,
`lifetime` and ready media ids. Optional `windows`/`linux` presets supply firmware
hints only; `start:false` leaves hardware Off with an inactive lease. Omit `cpus`
by default to use all host logical CPUs within the supported maximum, host per-VM
limit and remaining host/user CPU budgets. The service chooses the count once
during creation; an explicit positive value overrides that choice. Owner/admin
access uses the foundation's `ParentDelegate` policy hook; rotated primary tokens
can create their own children under the owner's current allowance. Existing child list/read and
capability routes project the new records. `DELETE /vms/{child}` runs `child-delete`.
Primary creation and ISO patching are unchanged.

Admission uses `IAdmissionStore`: the queued job, child record, media references,
operation key and capacity reservations commit together. The job runner owns the
maintenance handle from before admission through terminal completion. Phases are
persisted and streamed as `phase` SSE events alongside existing progress/state
messages. `X-Construct-Operation-Key` (or request `operationKey`) supports replay;
a conflicting fingerprint is refused. Migration 400 adds the durable key store
and exposes `InsertInTransaction` for the integrator's SQLite admission store.

`ChildCreateJob` validates hardware before allocation, resolves ready media,
creates hardware/disk/DVDs through `IChildVmDriver`, verifies the immutable id and
attached media, persists a derived start intent before boot, confirms Running,
activates the lease from the original intent timestamp and
confirms reservations. The result contains boot/state/network facts and no guest
installation claim or credential. Guest addresses remain unverified. Failures
attempt rollback; unverifiable ownership and incomplete cleanup retain the VM row
and capacity for recovery. `ChildDeleteJob` removes forwards/network intent,
references, dedicated auxiliary media and capacity only after successful cleanup.

`HyperVChildDriver` invokes the optional PowerShell contract through fixed argv
and a JSON stdin descriptor. Dependency stdout/stderr and exception details are
never forwarded to logs or job progress. The driver resolves Hyper-V's default
storage before admission when `VmStorageRoot` is empty. It writes an exclusive
ownership sidecar at the canonical configured/default VHD location for partial-create
and partial-delete retries, including when the descriptor overrides the disk path.

The integrated service supplies SQLite admission, media registry/transfer and
capacity inventory/reconciliation. Lease scheduling, cascade deletion and delegated
creation are described below. Guest-address adapters remain separately owned;
network capability reports remain authoritative. Linux recording-runner tests
establish command construction, not Hyper-V execution.

Probe attempts on 2026-09-07: the relay returned Windows PowerShell
5.1.26100.9168. Initial attempts failed to start because of host thread/paging-file
resource exhaustion. A later read-only check reported 6,598,504 KiB free physical
memory, and the latest driver probe reached `New-VM`, which threw
`System.OutOfMemoryException`. Its `finally` removed the ownership marker and
probe files and reported `CLEANUP COMPLETE`, including a VM absence check.
Storage placement ran, but no successful child creation, firmware, TPM, media,
boot order or shutdown validation is claimed. A subsequent read-only inventory
query successfully exercised `Get-VM`, `Get-VMHardDiskDrive -VM`, `Get-VHD -Path`
and `Get-VMNetworkAdapter -VM`, including sizes, disk paths and reported addresses.
It also confirmed zero probe VMs and absence of the probe directory, disk and marker. No service or host
settings were changed. The stage-0 feasibility report is separate prior evidence.

Stage 2 Linux verification: solution build **0 warnings, 0 errors**; **748 .NET tests**
(42 added to the integrated 706-test baseline); **22 Node suites / 4,686 checks**;
**17 PowerShell suites / 3,046 checks or scenario groups** (child driver contract 131,
host installer 368); **19 Bash suites / 801 checks**, including contract parity (5)
and fake-service end-to-end (38). The Node root-only unwritable-spool check and
PowerShell Windows-only DPAPI check are skipped. The end-to-end test used the existing
build and stopped its test service. Local primary-driver source remains byte-identical.

Reproducing this matrix on this Linux VM requires the suite environment used by
this run: `T3CODE_BUILD_SOURCE=prebuilt` and
`SYSTEMD_UNIT_PATH=/usr/lib/systemd/system` for Bash, and an existing `/home/agent`
for `provision-diskcheck` (this run created it temporarily and removed it after
testing). Without those prerequisites, `idle-report` and `provision-diskcheck`
fail on both the baseline and this branch. Git-initializing tests use process-only
`GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=init.defaultBranch GIT_CONFIG_VALUE_0=main`.
The final child script also parsed on the actual Windows PowerShell
5.1.26100.9168 host with **zero parser errors**, using in-memory source only.

### Console API

`console` in `apiFeatures` advertises the bounded screenshot/input API. All
paths below start with `/api/v1/vms/{name}/console`. Every call uses the current
`ConsoleOperator` policy: owner/admin for a primary (including its own primary
VM token); the foundation's child owner/parent/shared-caller policy for children.
Legacy VM tokens are refused. Sessions are bound to their creating principal
and VM, and cannot bypass disabled users, changed sharing, or deletion fences.

| Route | Result |
|---|---|
| `GET /capabilities` | Device presence, native resolution, capability levels and interactive-video refusal reason. |
| `POST /sessions` with `{}` | `201 {sessionId, expiresAt, screen:{width,height}, capabilities}`; expires in 60 seconds, at most four sessions per VM. |
| `POST /sessions/{sid}/renew` | Extends expiry by 60 seconds and refreshes native dimensions. |
| `DELETE /sessions/{sid}` | Closes this caller's session. |
| `GET /sessions/{sid}/screenshot?width=&height=` | `image/png`; omitted dimensions use current native; `X-Construct-Screen-Width/Height` report native dimensions. |
| `POST /sessions/{sid}/keyboard` | `{kind:"text",text}` (512 chars), `{kind:"key",keyCode,press}` (true/down, false/up, null/tap), `{kind:"scancodes",scancodes:[...]}` (64 bytes), or `{kind:"ctrlAltDel"}`. |
| `POST /sessions/{sid}/mouse` | `{kind:"moveAbsolute",x,y}`, `{kind:"moveRelative",dx,dy}` (−128…127), or `{kind:"click"|"press"|"release",button:1|2|3}`. |

Sessions permit four captures and 50 combined keyboard/mouse events per second. Rate-limit responses include
`retryAfterSeconds` and `Retry-After` (1 second for events, 60 for the session cap).
Bodies are bounded at 16 KiB, images at 4 MiB, and captures at 4,194,304 pixels.
Dimensions must be positive and no larger than native; absolute coordinates are
native pixels within the current screen. Session restart/expiry returns `410
console-session-expired`; limits return `429 rate-limited`. Keyboard/capture
runtime failures return `409 console-unavailable` with the numeric WMI return
value. Mouse failures return `applied:false` and the device, return value and
available relative fallback; absent devices return `409`. If only PS/2 is present, absolute movement
returns `device:syntheticMouse` with `fallback:moveRelative`. Every mutation is
audited with operation, owner, initiator and target; text is recorded only as a
character count. Screenshot responses are not cacheable.

Sessions live in memory and end on service restart. Explicit key/button down
operations should be paired with releases by the client. There is no video
stream or guest application delivery acknowledgement. `--fake` returns a
deterministic one-pixel PNG, keyboard success and a synthetic-mouse failure;
a VM observed Off cannot open a fake console session.

Implementation and transport details: [driver guide](../docs/drivers.md#service-console-transport).
The Windows program is PowerShell 5.1-compatible; no deployment or LocalSystem
service validation is implied by Linux tests or elevated relay probes.

Console adapter probe attempt, 2026-09-07: Windows PowerShell **5.1.26100.9168**
was read successfully through the elevated relay. A read-only inventory showed
only `vm-1`; free physical memory was **7,345,060 KiB**. Two attempts to stage
and execute the console probe encountered Windows PowerShell CLR startup failure
`HRESULT 80004005` (`exit -65536`), including a staging-only invocation. The
console WMI program and probe VM creation **did not run**. The partial file under
`C:\Temp\hostadmin-probe\console-s2` was removed; final readback reported
`probeCount:0` and `tempExists:false`. No services, existing VMs, firewall rules,
scheduled tasks or service data were changed. The earlier feasibility report's
successful WMI probes remain historical evidence; they do not validate this
new adapter. Production `IProcessRunner` execution on Windows, LocalSystem,
guest text/pointer behavior and PS/2 fallback still require host validation.

A later retry after review reached Hyper-V: the fixed script was staged under
`C:\Temp\hostadmin-probe\console-s2`, then this exact creation was attempted:
`New-VM -Name hostadmin-probe-console -Generation 2 -MemoryStartupBytes 512MB
-NoVHD -SwitchName 'Default Switch'`. It failed while accessing the configuration
store with **0x800705AA**, insufficient system resources, reporting prospective
GUID `ad3d75e7-06a5-43c4-aa56-b23c7864c1de`. No Start-VM, console WMI call, input,
or screenshot capture ran. The staging directory was removed by `finally`;
filesystem readback under the default Hyper-V root found **0** matching GUID
artifacts and `tempExists:false`. A subsequent in-memory, no-VM conversion check
of the production RGB565 block failed with `System.OutOfMemoryException` and
returned no PNG. These later attempts add **no successful adapter or conversion
validation**. The reviewer's separately reported successful synthetic conversion
is their evidence only, not this implementation's Hyper-V validation.

Final cleanup readback used `Get-WmiObject` in `root\virtualization\v2`,
`Msvm_ComputerSystem`, with a filter on that exact failed-creation GUID; it
reported **probeGuidInstances:0**. The failed probe is neither registered nor
represented by a matching artifact under the default Hyper-V configuration root.
## Host release updates

### Updates

One action updates a host (design 12.1): `POST /host/updates/run` (admin) reads the manifest of
the host's channel (`updates.channel` through `ReleaseChannel`) and answers `200 {state: "up-to-date"}`
or `202 {state: "started", jobId, updateId}`. The job stages the package with `PackageStager`
(download, SHA-256 against the channel manifest, file coverage), waits for running jobs, and hands
off to the updater with `restoreDatabase: false`: the updater copies the database, swaps the files,
restarts and checks health, and puts the previous files back when the new version does not come up.
It never restores the database; the copy stays for a manual restore ([host releases](../docs/host-release.md#updating-a-host-in-one-action)).
Errors: `409` with the update codes below (`update-in-progress`, `drain-timeout`, …), `502` for
`release-source-*`, `503 maintenance`. `GET /host/updates/status` adds `version`, `channel`, `auto`,
`available` (`{version, commit}` or null), `availableError` and `databaseCopy` to its old answer.
With the host setting `updates.auto` (default off) the host runs the same action once an hour when
its channel offers a release it does not run, but not again for a release that already failed here.

VMs follow with the existing `provision` job and their stored settings, one VM after the other:

| Route | Who | What |
|---|---|---|
| `POST /me/vms/reprovision` | an enrolled user | The caller's own primaries on this host. `202 {vms}`; each VM gets a `provision` job, and one that is off is started first. |
| `POST /host/vms/reprovision` | admin | Every primary on this host that runs: one that is off is skipped, since it may be another user's. |
| `GET`, `PUT /me/updates` | an enrolled user | `{autoReprovision}` (default false): after this host updated itself, it reprovisions the user's VMs. |
| `GET /vms/{name}/update` | that primary's token or its owner | `{newerPayload, availableCommit, appliedCommit, hostUpdate}`; `hostUpdate` (`{version, commit}`) only when the VM's owner is an admin of this host and a host release is out. |
| `POST /vms/{name}/update` | that primary's token or its owner | Starts the VM's reprovision (`{jobId}`), starting the VM first when it is off. When the owner is an admin and a host release is out, runs the host's update instead (`{hostUpdateId, hostJobId}`) and reprovisions this VM once that update succeeded (starting it first when it is off) and the owner's other VMs that run. |

A VM a user asked for is started first when it is off (*Provisioning from the engine*). The engine's own chains never
start a VM: the reprovisions after an update the host ran by itself (`autoReprovision`), the owner's other VMs that follow
an admin's VM update, and the admin's every-VM route skip a VM that is off before any job exists, with an information
line in the engine's log. Its update stays due, and a later manual update starts and updates it. A VM that cannot start
its job (no stored settings, another job running) is skipped and logged too; a service restart ends a running sequence.
Nothing here reprovisions another user's VM except the admin's every-VM route.

### The release protocol of the old routes

The Admin-only `/api/v1/host/updates/{check,stage,apply,cancel,resolve}` POST routes and
`GET /api/v1/host/updates/status` implement the `main` release protocol. Status
and phase history persist in migration 600's `host_updates` table. Staging/application
acceptance persists the queued job, replay key and update transition in one SQLite
transaction. The job's operation ID remains readable after reconnecting.

Host releases contain compressed self-contained and framework-dependent Windows ZIPs and a
self-contained Linux ZIP with matching scripts and `updater/update-construct-host.sh`.
Linux staging selects `linux`. Windows updates use the self-contained engine so shared runtime servicing cannot remove assemblies from a running service. Windows conversion prefers FDD when `dotnet --list-runtimes` reports the
manifest's required shared frameworks, currently .NET 10 and ASP.NET Core 10.
Missing runtimes or older manifests select self-contained. The selected source is
recorded in `install.json`; the installer validates a supplied FDD publish directory
and preserves any existing updater-owned ledger.
Archive verification checks compressed size, SHA-256, per-file hashes, a 256 MiB
entry limit and the declared inflated total capped at 1 GiB. The self-contained
manifest fields retain their original names and meaning.

`Update-ConstructHost.ps1` is an independent Windows PowerShell 5.1 scheduled task. It
performs list-based replacement, retains complete verified backups, preserves production
settings/data, checks the TLS-pinned loopback health handshake and `admin db check
--json`, and records recovery outcomes locally. `Install-ConstructHost.ps1 -AclOnly`
reuses the existing hardening logic without changing configuration or service registration.
Mutating admin CLI verbs hold `admin.lock` and recheck the maintenance marker;
`admin db check --json` opens SQLite read-only and runs `PRAGMA quick_check` without
migration, platform initialization or taking that lock.

On Proxmox, `update-construct-host.sh` runs in a transient systemd unit, uses the same durable
recovery records and fences, and takes locks with `flock`. Python verifies SHA-256 coverage and
the health endpoint's SHA-1 certificate pin before sending the handoff credential. The pin is
derived from the host's PFX when no `CertThumbprint` is configured. The Linux installer records
owned-file hashes in `install.json`; package scripts are used unless `--source` selects a checkout.

The `updates` API feature becomes available after manual installation. Releases need no
signing configuration; downloads use the host-local GitHub repository over HTTPS and
verify manifest identity and SHA-256 payload coverage. See
[release/deployment notes](../docs/host-release.md) and
[Updating the host](../docs/remote-host.md#updating-the-host).

Additional Linux checks:

```sh
bash test/host-package.test.sh
pwsh -NoProfile -File service/tests/host-updater.test.ps1
bash service/tests/host-updater.test.sh
pwsh -NoProfile -File service/tests/host-release-installer.test.ps1
dotnet test service/Constructd.sln --filter 'FullyQualifiedName~Updates'
```

### Phase 3 admission integration

VM/media admission now uses the production `SqliteAdmissionStore`: the operation key,
VM, media/upload rows, references, reservations, cascade or deletion fence and queued job
commit in one IMMEDIATE transaction under the capacity ledger gate. Refusals and failed
compare-and-set writes roll back the whole plan. Memory persistence uses the equivalent
in-memory transaction regardless of which hypervisor platform is selected. Earlier
sections describing production admission as a placeholder are superseded by this section.

A failed job launch retains its fence and capacity for evidence-based recovery. A child
start whose runtime reservations were swept re-admits missing resources under a derived
recovery operation id, retaining the create operation's existing storage holds. Durable
start-intent replay includes those derived holds and keeps the original activation clock.
Linux tests exercise both persistence modes, including SQLite child creation, partial
runtime recovery, cascade acceptance/refusal and synchronous mutation rollback. No
Hyper-V execution is implied by these tests.

### Child delegation, leases and lifecycle

A rotated **primary** VM token can create and manage children of its own primary.
Legacy VM tokens retain their existing scope; child VMs receive no service credential.
Identity discovery returns the owner's effective delegation allowance. Requests resolve
that allowance again, including host caps and primary overrides.

`POST /vms/{name}/lifecycle` accepts `start`, `restart`, `shutdown`, or `save`.
Child `start` requires a new allowed `lifetime` (`5m` or longer, in minutes/hours/days;
`never` requires policy permission). Off, Saved and Paused can start; Running answers
`already-running`. Starts reserve capacity against the **owner**, even for shared callers.
`POST /vms/{child}/lease` explicitly renews a running child's lease. Restart and save do
not renew it. Shutdown/restart return jobs, whose graceful shutdown uses
`lifecycle.gracefulShutdownTimeoutSeconds` (default 300). Unsupported guest integration
and timeout are structured job failures; neither triggers force-off.

The lease scheduler selects only persisted due deadlines and uses an injectable
clock. Capacity reconciliation performs external-start detection and completes
interrupted start intents using its existing per-VM observation; memory mode runs
that work at the configured capacity reconciliation interval. Powered-off
creation stays inactive until a start supplies its lifetime. Service/host downtime never
extends a deadline. Expiry shuts down gracefully and never deletes. Failed expiry marks
the lease overdue, retains capacity, and retries after `lifecycle.leaseRetrySeconds`.
A start intent that reached Running before an interruption completes from its original
clock; stale generations cannot start again. An external start without an active lease
becomes overdue. Primaries are excluded from lease expiry and children from primary idle
policy. `Constructd:Lease:SchedulerEnabled=false` disables background ticks for tests.

`PUT /vms/{child}/sharing` accepts only `private` and `host`. Registered users and primary
tokens may operate host-shared children, subject to the owner's policy. Delete, sharing,
lease renewal and hardware/media administration remain owner/admin operations. Switching
back to private removes shared console sessions and invokes exposure/network revocation;
new requests reauthorize immediately. Already-open job event streams continue. Jobs
are readable/cancellable by owner/admin or their initiating user/primary token; primary
tokens cannot consume primary provisioning secrets.

Deleting a primary with children first returns `cascade-confirmation-required`, the
exact private/shared child list and a ten-minute confirmation token. Submit that token
as `{ "cascade": { "token": "..." } }` on DELETE. A changed child scope requires a new
confirmation. Acceptance atomically closes the primary to new children, clears its token,
fences every child and persists the job. Failed cleanup retains ownership and remaining
storage charges; repeat deletion with a fresh preview to retry. Disk capacity is released
only after confirmed artifact removal. The primary is removed only after child cleanup.

These service paths are tested on Linux using the fake hypervisor and real SQLite;
this stage does not add Hyper-V field-test evidence.

Primary create/start also enters the shared capacity ledger; the primary provisioning
sequence and one-time credential channel are preserved. Observe remains the default.
Owner child counts and tightened parent counts are enforced separately and atomically.
Storage holds survive uncertain cleanup; pre-incarnation save holds are reconciled against
the discovered VM rather than duplicated. Discovery now advertises `children` and `media`.

Primary state reads no longer update the stored inventory row. In SQLite mode, listings
reflect the latest capacity reconciliation; memory-mode primary listings retain the last
service mutation state. State-probe failures (`unknown`) refuse create/start even in
Observe mode. Primary start returns the state observed immediately after the driver
call; it does not wait for Running. Validate these compatibility exceptions on the
real host, including a delayed start that initially reports Unknown.

Owner/admin and the owning primary token may update an off child's hardware or media with
`PUT /vms/{child}/hardware` and `PUT /vms/{child}/media`. Shared callers are refused.
CPU/RAM and supported firmware settings are applied through the child driver; disk growth
currently returns `unsupported-capability`. Media null values detach the corresponding
slot. References protect both sides of a partial attachment. If configuration is
interrupted, startup returns `configuration-incomplete`; retry the same configuration
request to complete it. Runtime capacity is evaluated using the updated hardware on start.

`POST /vms/{child}/media/release` (same callers, optional body `{"delete": true}`) ends the
installation phase while the child is running or off. It live-ejects the install slot,
removes the install references, and then clears the `dedicatedTo` binding of every released
or dedicated medium the child no longer references. With `delete`, those media are deleted instead.
Shared or foreign media is only detached. With `delete`, media still referenced by
another VM is unbound and reported as `in-use`. The response is `{name, ejected, media: [{id, name,
role, sizeBytes, outcome}]}` with outcome `deleted`, `released`, `in-use` or `retained`
(the file is still held open; daily cleanup retries). The endpoint refuses during a job
(`operation-in-progress`) or an unfinished configuration change (`configuration-incomplete`).

Pending media intents durably project `observed.storageProblem = "media-unverified"`;
capacity reconciliation cannot clear the flag. Only successful same-request retry or
VM deletion settles an interrupted attachment. Configuration retries tolerate intervening
power-generation changes when the same incarnation is confirmed Off under its VM gate.

## Child network adapters

`network` discovery advertises child connectivity through the existing forward
routes with distinct `ForwardDestination` identity. `ForwardRequesterHandler`
retains the old policy for primary targets and resolves admin/owner/parent/shared
relationships for child targets. Host policy is checked after that relationship:
both `network.hostForwardsEnabled` and the destination owner's `AllowHostForwards`
must allow it. Hyper-V then refuses child host forwards with
`409 address-unverifiable`, `reason: no-address-authority`. Client forwards use the
requester's primary as their SSH carrier. Child guests receive no credentials.

`HyperVGuestAddressProvider` invokes `Get-ConstructVmAddresses` through
`IProcessRunner` argv and JSON stdin. It resolves the immutable VM id, reads each
adapter's KVP reports and MAC/switch facts, and correlates management adapter MACs
with host NICs for switch-bound subnets and neighbor facts. Every reported address
is unverified. Missing evidence fails closed. `GuestAddressResolver` rejects stale
incarnations, incompatible switches, forbidden addresses and conflicts with current
or previously used addresses of other managed VMs. Migration 700 stores child
forward destinations, address-use history and `network_rules`; primary destination
columns remain null. Destination changes clear stale acks without resurrecting a
concurrently removed forward. Host forward argv uses the destination address/port
only for a verified destination (a future-authority seam tested with synthetic inputs).

`INetworkPolicyReconciler` has `OnVmCreatedAsync`, `OnSharingChangedAsync`,
`OnAddressChangedAsync`, `OnVmDeletedAsync`, periodic `ReconcileAsync` and rule listing.
Create/delete jobs invoke their hooks. The sharing endpoint calls its hook after
committing: it revokes shared exposure and updates intended rules. Periodic
reconciliation also repairs missed sharing events, missing VMs and disabled consumers.
`NoIsolationNetworkPolicy` persists `parent-child` and
`shared-consumer` peers with `state: intended`, returns `IsolationLevel = "none"`,
and audits changes. It does **not** enforce packet isolation.

A future Proxmox/firewall adapter receives the VM incarnation, reporting adapter,
switch-bound subnets, host addresses, authoritative IP allocations via
`IAddressAuthority`, requester/owner/parent/sharing identities, desired peer rules
and requested ports/modes. It consumes VM-created, VM-deleted, sharing-changed and
address-changed events, plus periodic reconciliation. It must revoke stale rules,
report actual enforcement failures and supply an allocation authority before child
host forwards can be admitted. No Proxmox/firewall adapter or IP authority ships
here. Linux recording-runner, fake API and pwsh checks are not Hyper-V validation;
Windows PowerShell 5.1/LocalSystem execution remains a field-test requirement.

Run the guest-network script checks with
`pwsh -NoProfile -File service/tests/Constructd.Tests/Network/network-script.test.ps1`.
The same suite is included in the Windows PowerShell 5.1 job of
`.github/workflows/iso-installers.yml`. Each reconciliation tick repairs primary host
forwards first, then captures one all-VM network snapshot in one PowerShell process,
shared by child exposure and intended-rule reconciliation. Each pass has a separate
failure boundary. Failed snapshot collection logs a bounded category or exit code;
process output and exception text are never logged.

Snapshot collection skips registry rows already marked absent. A missing, in-flight
or replaced VM produces a per-VM empty result and sanitized warning; sibling VM
reports and host facts remain available. Host-wide collection failures still fail
closed for the complete snapshot.

## Linux host-administration end-to-end validation

Run `dotnet test service/tests/Constructd.Tests --filter FullyQualifiedName~HostAdminEndToEndTests`
(requires .NET 10, Node, curl and jq). `HostAdminEndToEndTests` also runs in the normal solution test suite. It skips
itself off Linux or when bash, Node, curl or jq is missing from PATH, so the
portable solution test command remains usable on other hosts. The Bash wrapper
requires its tools and fails if they are missing. The test launches
the real API entry point on a dynamically assigned loopback Kestrel HTTPS port,
using the `Constructd:Fake=true` composition (equivalent to `--fake`) and a private
SQLite database. A temporary certificate is trusted by the guest CLI through
`CONSTRUCT_SERVICE_CA_FILE` and pinned by the actual extension HTTP transport.
The Node story invokes `bin/construct vm`, `extension/src/remotehost.js` and HTTPS
requests; it never substitutes their HTTP implementations.

The test assembly controls the clock, inventory, shutdown outcome and update
maintenance gate over its child process's stdin/stdout. No test-control endpoints
or configuration bypasses are added to the service. Media uses the production
HTTP transfer/upload implementation with a test-only loopback URL policy and
socket handler, backed by a local HTTP ISO fixture server. This exercises actual
bytes, hashing, upload chunks and references; production public-address/DNS
pinning remains covered by the media unit tests.

Coverage includes enrollment and allowances; primary creation and token rotation;
URL and dual-upload child creation; shared inspection, lifecycle, console and
client forwards with owner-only operations refused; revocation on private sharing;
two concurrent starts competing for the last GiB; shutdown/save/restart semantics;
failed and successful lease expiry with retry; disabled host forwarding through
both child and parent; drain/freeze/refusal/reopening; legacy token restrictions;
and cascade confirmation invalidation when another child is created. It compares
HTTP mutation counts against SQLite audit entries, including failures, and checks
CLI/job/audit/service logs for credential and auxiliary-media sentinels.

All listeners, subprocesses, media, token files, certificates and databases belong
to the test and are disposed afterward. The update test exercises its real gate,
not release staging, scheduled-task handoff or a Windows service restart. Fake
hardware, ISO signatures and console PNGs do not demonstrate a bootable installer,
guest OS installation, packet isolation or Hyper-V/LocalSystem operation.

Final delivery review adds the Admin-only `/api/v1/host/iso-catalog` projection,
evidence-based abandoned admission recovery and stricter host-local update trust.
See [review dispositions](../docs/plans/host-administration-final-review.md) for
regressions, explicit compatibility deviations and remaining Windows field checks.
Unenrolled identities receive only the reduced health response.

## Source cache

Remote reprovisioning reuses the original `construct-source-<commit40>.zip` from the immutable
`host-<commit40>` release in the trusted `updates.repository`. The service validates the tagged
manifest, `sourceSha256`, declared length and ZIP structure before publishing it. It never
extracts the ZIP. Guests pull it with their own VM token and independently verify the size/hash
supplied by the PC over its pinned service connection.

Migration M800 adds `source_cache` and `vms.source_commit`. Files are flat `<commit>.part` and
`<commit>.zip` under Source.RootDir. States are `downloading → ready`, or `downloading/ready →
deleting → failed`. Downloading, ready and deleting rows retain their byte reservation until
both files are confirmed absent. Admission pins the VM, operation key and queued job in one
transaction without capacity inventory I/O. Guest-reported commits also pin items, including
abbreviated commit prefixes. Deleting a VM removes its pin only.

Ready source stays indefinitely: the daily and admin cleanup jobs only retry deleting rows,
remove failed rows older than 24 hours and orphan files older than one hour. At the hard cap,
`source-cache-full` makes clients upload as before; an admin must delete unused entries to
make room. Pins require explicit forced deletion. Restart recovery removes interrupted
parts/renamed ZIPs and demotes missing ready files; failed removal retains the reservation.

Lock order is per-commit gate, catalog lock, SQLite. Catalog sections contain no file I/O or
gate waits. Downloads for one commit coalesce, while different commits can download in parallel.
Every serve checks size and SHA-256 before sending bytes. Readers hold an open stream;
deletion waits for zero readers and a closed handle, including on aborted HTTP transfers.

Audit actions are `vm.source.ensure`, `vm.source.fetch`, `source.fetch.completed`,
`source.fetch.failed`, `source.corrupt`, `source.removed`, `source.recover`,
`host.source.cleanup` and `host.source.delete`. Job errors are bare safe codes, and neither
job results nor audit details contain tokens. See the [source contract](../docs/plans/remote-reprovision-source-cache.md)
for response headers, failure codes and concurrency details.

### Hyper-V Windows license reuse preview

`Constructd:WindowsLicenseReuse` is disabled by default pending real-license and
tenant-security validation. `Constructd:VamtModulePath` identifies the installed
Microsoft VAMT PowerShell manifest for proxy CID acquisition. The
[Windows guest guide](../docs/child-vms.md#hyper-v-license-reuse-preview) describes
the retained-machine lifecycle, explicit reactivation action, budget accounting,
status fields and remaining live validation requirements. Proxmox retains its
existing activation/deletion behavior and gains periodic license observations.
