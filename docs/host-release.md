# Host releases and deployment

Construct uses one published commit for source, the control panel, and the Windows and Proxmox
hosts. Every push to `main` runs `.github/workflows/host-release.yml`: build the
self-contained and framework-dependent Windows x64 executables and the self-contained Linux host, package their scripts and the source archive,
generate the manifest, then publish. **No tests run in GitHub Actions.** Run the
regression checks locally before pushing. The ISO builder is released separately and
resolved through `config/iso-builder.json` (latest release by default).

Nightly prereleases, the channel manifests and release cuts for the new stack: [Release flow and channels](release-flow.md).

The old per-user tray app, Construct Companion, shipped independently as `companion-<commit>`
releases, published with `--latest=false` so the complete Construct manifest remained at the
latest-release URL. It is no longer built; the device agent ships inside the Construct release.


The immutable tag remains `host-<40-character commit>` for compatibility. Its assets
are:

| Asset | Contents |
|---|---|
| `construct-host-<commit7>-win-x64.zip` | Self-contained host, scripts and updater |
| `construct-host-<commit7>-win-x64-fdd.zip` | Framework-dependent host, same scripts and updater |
| `construct-host-<commit7>-linux-x64.zip` | Self-contained Proxmox host in `service/`, matching `scripts/`, `updater/update-construct-host.sh`, and an in-archive `SHA256SUMS`. |
| `construct-source-<commit40>.zip` | Pinned Construct source archive |
| `manifest.json` | Identity, compatibility, runtime requirements, hashes and sizes |
| `SHA256SUMS` | Host payload file hashes and all release archive hashes |

The panel and both host platforms discover the current release at:

```
https://github.com/permissionBRICK/The-Construct/releases/latest/download/manifest.json
```

This direct asset download does not use GitHub's REST API quota. The manifest
includes the repository, main ref, commit, immutable tag, build time, package
version, archive names, sizes and SHA-256 hashes, plus host database/config
compatibility. Clients validate the identity and use `/releases/download/<tag>/...`
for subsequent downloads, even when another release becomes latest mid-update.
Installed source markers come from the downloaded revision or local checkout, never
from a subsequent remote HEAD lookup. The panel says "update available" without a
commit count. A hash difference also includes a local development build that differs
from the published release; it does not establish which commit is newer. Explicit
non-`main` source refs use manual branch downloads and no automatic main-release offer.
Forks tracking `main` need their own complete releases using the same workflow.

Publication is serialized across main runs. Assets upload to a draft first; only a
complete release becomes public, then advances GitHub's latest pointer. Failed builds
leave the previous release current. Ancestry checks prevent an older queued run or
manual rerun from replacing a newer release. After a history rewrite, only the current
main tip may replace an unrelated latest commit. Published assets are never overwritten
on retry. GitHub may coalesce pending runs during rapid pushes; clients get the newest
successfully published commit rather than every intermediate push.

The Windows host ZIP contains `service/`, `scripts/`, `updater/Update-ConstructHost.ps1`, and
`SHA256SUMS`; Linux uses `updater/update-construct-host.sh` with the same layout.
The additive Linux keys are `linuxAsset`, `linuxSha256`, `linuxSizeBytes`,
`linuxSumsSha256`, `linuxUncompressedSizeBytes`, `linuxUpdaterPath` and
`linuxUpdaterSha256`. Older releases can omit them. The Linux payload is self-contained.
The detached manifest avoids a circular ZIP hash. All host ZIPs use Optimal
compression. `payloadUncompressedSizeBytes` and
`frameworkDependentUncompressedSizeBytes` declare the respective total inflated
bytes, including `SHA256SUMS`. Extractors replace the former 4× ratio rule with
absolute limits: 256 MiB per entry, 1 GiB total, at most 20,000 files, and an exact
match to the manifest total. They check central-directory lengths and bounded
inflated data before creating destination files. File hashes also catch ZIP readers
that truncate a dishonest entry to its declared length. The updater checks the
archive's entry lengths against staged files before replacement. Legacy manifests
without totals retain the absolute limits. `SHA256SUMS` covers every host payload
file. The source ZIP uses compressed tracked files and carries `.construct-revision`. It leaves
out what only the repository needs (tests and fixtures, the .NET sources of the host service
and the Companion, design notes, CI, release scripts), listed as `export-ignore` in
`.gitattributes`; `Update-Construct.ps1` removes files an older archive shipped so the
checkout matches the release.
The control panel packages its VSIX locally without Node or dependency installation.
Releases never include live settings, data, private keys, or the separately downloaded
ISO executable. Agent tool version checks (Codex, OpenCode, T3 nightly) are independent
and can still use their upstream APIs.

Windows service updates use the self-contained package to survive shared runtime servicing.
Guided host conversion prefers the FDD package when
`dotnet --list-runtimes` lists all manifest requirements at the required major
version. The current host needs `Microsoft.NETCore.App` and
`Microsoft.AspNetCore.App` at major 10; the Companion additionally needs
`Microsoft.WindowsDesktop.App`. Requirements come from each FDD publish's
runtimeconfig, which reflects its target framework and transitive framework
references. Missing dotnet, missing frameworks, and preview-only runtimes select
the self-contained asset. An SDK never triggers an automatic Companion build.

The existing `payloadAsset`, `payloadSha256`, `payloadSizeBytes` and `sumsSha256`
continue to describe the self-contained package. Additive
`frameworkDependentAsset`, `frameworkDependentSha256`,
`frameworkDependentSizeBytes`, `frameworkDependentSumsSha256`,
`frameworkDependentUncompressedSizeBytes` and `runtimes` describe the alternative.
Each `runtimes` entry has `name` and `majorVersion`. Manifests without these fields
keep self-contained selection. Publication verifies both packages and uploads
both before making the draft public.

Staging pins the selected variant in its verified record and staged descriptor.
Re-verification and the independent updater use that variant's hashes and sizes.
If its runtimes disappear before apply, verification refuses the update before
stopping the service. Successful install records `source` as `framework-dependent`
or `self-contained` in `install.json`. `Install-ConstructHost.ps1` consumes an
already-published directory; it validates FDD runtime availability and records the
variant for a fresh installation. It preserves an existing updater-owned ledger
byte for byte, including ISO timestamp strings on Windows PowerShell 5.1. It does
not download or build the service. When a previous ledger has no non-empty file
array, the updater scans the service/scripts trees for its backup and uses that
verified backup's file list for stale-file removal and rollback. Configured source,
ISO and media cache roots remain outside that code-file list, including custom
paths outside the data directory. Health and rollback rules are
unchanged.

## Updating a host in one action

The new stack updates a host with one admin action, `POST /api/v1/host/updates/run`
(design 12.1). It reads the manifest of the host's channel (`updates.channel`: `stable`,
`nightly` or a manifest URL, see [Release flow](release-flow.md)), answers `up-to-date`
when the host already runs that commit, and otherwise starts one job: download the host
package the manifest names and check its SHA-256 (the hash in `packages` must equal the
release keys of the same manifest), wait for running jobs, and hand off to the updater,
which copies the database into `<DataDir>/updates/backup-<updateId>/`, swaps the files,
restarts the service and checks its health. When the new version does not come up, the
updater puts the previous files back and starts the service again.

The database is never restored automatically on this path (the handoff carries
`restoreDatabase: false`). The copy stays in the backup directory; `GET
/api/v1/host/updates/status` names it as `databaseCopy`. **Known risk:** when the new
version migrated the database and then failed its health check, the previous version may
refuse to start on the migrated database. The admin then restores the copy by hand: stop
the service, copy `constructd.db` (and `-wal`/`-shm` when present) from the backup over the
database at `Constructd:DatabasePath`, start the service. `last-update.json` in
`<DataDir>/updates` records what the updater did.

`GET /api/v1/host/updates/status` also answers `version` (this build), `channel`, `auto`
and `available` (the channel's release when the host does not run it, read at most every
15 minutes; `availableError` when the channel could not be read). The state and error of
the last run are `current.state` and `current.error`, as before.

With the host setting `updates.auto` (`PUT /api/v1/host/config`, off by default) the host
checks its channel once an hour and runs the same action by itself when a release it does
not run is out. A release whose update already failed on this host is not tried again by
itself; run it by hand after fixing the cause.

After an update succeeded, the host reprovisions, one after the other, the VMs of users who
turned on `autoReprovision` (`PUT /api/v1/me/updates`) and the VM that asked for the update
through its token. These reprovisions never start a VM: one that is off is skipped and its update
stays due until someone starts it or updates it by hand. An update the user asks for (the pop-out's
Update, a VM's Update or Reprovision, a Retry) starts a VM that is off first. See
[the service README](../service/README.md#updates) for the VM routes.

The old routes (`check`, `stage`, `apply`, `cancel`, `resolve`) and everything below about
them stay as they are for old clients, including the automatic database restore of a
breaking release on rollback. A later block removes them.

Host updates use GitHub Releases over HTTPS, matching the other Construct update paths.
No signing keys or signing secrets are required on hosts, development VMs or CI.
Production downloads use the host-local `Constructd:HostAdmin:Updates:Repository`
(default `permissionBRICK/The-Construct`); API configuration cannot redirect that source.
The manifest identifies the repository, main ref and immutable commit tag. SHA-256
checks cover the ZIP and every payload file; these checks detect corruption, while
authenticity relies on HTTPS and control of the configured GitHub repository.

Release-source failures report safe diagnostic codes: `release-source-rate-limited`,
`release-source-http-<status>`, DNS/TLS/proxy/connection failures, timeout, invalid
metadata, or asset size mismatch. Check responses include the upstream HTTP status
and GitHub's rate-limit reset time when supplied. Raw response bodies, exception
messages and signed asset URLs are never exposed. Staging failures retain their
actual phase (`check`, `download`, or `verify`). Older builds labelled every staging
failure `verify`; a blank commit in their failed update row means release selection
did not complete, not that ZIP verification failed.

To check release connectivity, run on the affected host:

```powershell
curl.exe -fsSL -D - -o NUL "https://github.com/permissionBRICK/The-Construct/releases/latest/download/manifest.json"
```

Older clients still query the REST release list until updated once. This checks the
interactive account's network path; the Windows service can have different proxy
or certificate settings. Successful access from a development machine does not
establish access from the affected host. A failure during staging does not replace
the service or interrupt VMs.

Windows production apply requires `Constructd:CertThumbprint` for the updater's loopback health
pin. On Linux, an absent thumbprint is derived from `CertPath`/`CertPassword` at handoff time.
While a renamed host keeps its previous certificate (`PreviousCertPath`/`PreviousCertThumbprint`),
that one is pinned instead: the loopback health check sends no SNI, so it is the one it sees.
Missing or unreadable certificate configuration is refused with `update-health-pin-required`
before drain or replacement.

Proxmox staging selects the `linux` variant and reports `no-linux-asset` when a release lacks it.
The launcher starts a transient systemd unit in its own cgroup. The Bash/Python updater takes
`updater.lock` and `admin.lock` with `flock`, checks the Linux archive and extracted files again,
and uses the same phases, fences and recovery outcomes as Windows. It records `source: release`
in the committed ledger. Logs are `<DataDir>/updates/updater.log` and
`journalctl -u construct-host-update-<updateId>`. See [the Proxmox update guide](proxmox-host.md#updating).

For a local package, publish to a new directory, then invoke:

```powershell
.\service\host\New-ConstructHostPackage.ps1 -PublishDir C:\Temp\publish `
  -FrameworkDependentPublishDir C:\Temp\publish-fdd `
  -OutputDir C:\Temp\host-release -Commit <commit40>
python scripts/package-construct-release.py --output C:\Temp\host-release --commit <commit40> --repository permissionBRICK/The-Construct
```

The packager uses the current worktree's tracked scripts. A production package must
therefore run from a clean checkout of the supplied commit; the Actions workflow does
that automatically. A test fixture executable is sufficient for the Linux layout test;
it is not a runnable Windows package.

**First rollout needs a manual installation.** Existing hosts cannot update themselves
until a version containing this API, maintenance protocol, independent updater, and
`admin db check` has been installed. Publish this version for `win-x64`, deploy its
matching scripts and service manually with the host owner's explicit approval, and
preserve/reuse the host's existing installer settings. Do not rerun the installer with
default parameters to perform an update. No installation or service restart on a real
host was performed in this delivery.

Host storage keeps the two most recent complete backups and the staged package for the
current update. Backups are pruned only after successful health verification and durable
commit. Keep published GitHub host releases indefinitely by default; if repository
storage requires manual pruning, keep at least the newest 20 releases and every release
still installed or referenced by an outstanding staged update. Never delete/rewrite an
existing `host-<commit>` release to replace its assets. Explicit recovery pins fetch
the manifest directly from that immutable tag, with no release-list window. Old
host-only tags remain usable as explicit pins: the updater obtains their payload
size through an HTTPS HEAD request when the old manifest omits it.

Recovery files are under `<DataDir>\updates`: `handoff.json` (contains a one-time health
credential; do not copy it into logs), `last-update.json`, `fence.json`, the staged files,
and `backup-<updateId>`. Read `last-update.json` when the service cannot start. It records
the failed phase, complete-backup flag, replacement flag, health attempts and manual
steps. Failure details are allowlisted diagnostic codes; arbitrary PowerShell exception
messages are deliberately excluded because dependencies can include secrets. Never rebuild an incomplete backup from an installation whose replacement began.

Task creation uses a Task Scheduler XML file, avoiding the `schtasks /TR` length limit
on default-layout resume commands. The XML contains no health credential.

The task exclusively holds `updater.lock` and `admin.lock`. Successful outcomes are
immutable: every resumption checks them before stop/replace/rollback. A `commitOnly`
fence forbids rollback; a `closed` fence revokes all updater authority; a
`rollbackAuthorized` fence permits recovery while mutations stay frozen. After a
pre-replacement interruption that has been closed, apply again: this drains anew and
builds a fresh backup while retiring the old fence under the updater lock. A safely
closed pre-replacement interruption can also be cancelled, freeing staging for a
different release; the closed fence remains to revoke a delayed task. The service
allows 30 seconds after the launch command completes for the task to acquire its
lock before treating a missing updater as interrupted.
Administrative resolution uses the API's `commit`, `abort`, or `close` action and checks
binary identity and installed file hashes where required. After `abort`, resume the
interrupted operation to run the authorized rollback.

Automatic binary rollback retains the database for additive migrations. A package that
requires a newer database reader or declares a breaking migration also requires the
complete database backup. Settings are never rewritten; required new settings must be
added by an administrator before staging. Rollback is only complete after restored-file
verification, service startup, loopback health authentication, and a read-only SQLite
`quick_check` succeed. A failed recovery remains in maintenance; it is never reported
as a successful rollback.

Linux validation uses Bash and PowerShell service/health fakes, recording process runners,
SQLite persistence, in-process HTTP integration tests, and package fixtures.
`Test-UpdateHealth` is fully replaced in the PowerShell suite; its real HTTP, certificate
and read-only CLI calls are not exercised there. Authorized rollback and `commitOnly`
resume control flow are exercised with those fakes. SCM survival, LocalSystem ACLs, real certificate pinning, running Hyper-V VM continuity,
and a Windows-client reconnection remain items for the contract's field-test checklist.
The Linux suite also tests real TLS pinning against a temporary loopback HTTPS server and a
fake admin CLI. A human must still test Proxmox systemd handoff survival, root ownership,
real database health, rollback and VM continuity on a node.

Phase 6 validation on Linux: .NET build **0 warnings / 0 errors**, **932 / 932**
tests; **24 Node suites**, **19 PowerShell suites**, and **21 Bash suites** passed.
The new updater suite has 49 assertions, installer/bootstrap suite 14, and
packaging fixture 87. The Bash total includes the frozen-contract compile check
(5 checks) and fake-service end-to-end (38 checks). Existing platform-specific
skips remain. A self-contained `win-x64` cross-publish and complete payload hash
verification also succeeded; the executable was not run on Windows.

Final-review packaging limits: the local packager labels current tracked script content
with the supplied commit without independently proving a clean, matching checkout; use
the guarded main-branch workflow for production. `minInstalledCommitDate` is emitted but
not enforced against an installed commit date. Preserved-name collisions are rejected
by the updater at apply, rather than during stage. A drain-state race can surface as a
failed operation instead of a dedicated conflict response. These remain follow-up items;
Linux package fixtures do not establish production provenance or Windows update health.

### Source reuse for remote reprovisioning

Hosts cache `construct-source-<commit40>.zip` from the immutable `host-<commit40>` release,
verified against `sourceSha256` and `sourceSizeBytes`. Keep the source asset and its manifest
available: newly provisioned hosts and an admin-deleted entry need to download them again.
Ready entries are preserved indefinitely until explicitly deleted or found corrupt.
`install.ps1` and `Update-Construct.ps1` also write a per-file source hash manifest outside the
checkout at `%LOCALAPPDATA%\The-Construct\source-manifests\<commit40>.sha256`. This identifies the
modified, missing and extra source files relative to that release;
a best-effort manifest-write failure leaves installation successful and uses upload fallback.

For remote reprovisioning, `-SourceMode auto` fetches the released commit from the host cache
and uploads only local changes as an overlay ZIP. The overlay carries modified/added files
and a deletion list; the guest validates and applies it before replacing its current repo.
The PC reports the changed-file count and compressed upload size. The limits are 5,000 changed
files and 64 MiB uncompressed; an unavailable change list or failed/oversized overlay falls
back to the whole checkout upload. Archive-mode local-artifact exclusions remain unchanged;
Git mode follows `.gitignore`. Project profiles still travel through config sync.
`-SourceMode cache` sends the commit without local changes and stops on cache errors;
`-SourceMode upload` retains the full pack/scp/unpack path. No host-service update is required
beyond the existing `source-cache` capability. Local Hyper-V transport is unchanged.
