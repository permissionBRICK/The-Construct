/* The contract between the screens and whatever serves them. The screens read one immutable `State`
   snapshot, re-render when `subscribe` reports a change, and call the actions. Nothing here knows about
   transport: `FakeBackend` serves invented data, `ApiBackend` the device agent and the engines behind it. */

export type Power = 'on' | 'off' | 'starting' | 'stopping';
export type Open = 't3' | 'vscode' | 'ssh';
export type ThemeMode = 'auto' | 'light' | 'dark';
export type Scheme = 'green' | 'blue' | 'copper' | 'mono';
export type Channel = 'stable' | 'nightly';

/** null: the engine did not report it. */
export interface Usage {
  cpuPct: number | null;
  memUsedGb: number | null;
  diskUsedGb: number | null;
}

/** A coding agent a VM can have; the engine's `codingAgents` ids. */
export type AgentId = 'claude-code' | 'codex' | 'opencode' | 'antigravity';

/** Settings of one VM. `hw` applies on restart, `disk` on reinstall, `services`, `identity`, `agents` and `swap` on reprovision. */
export interface VmSettings {
  hw: { memGb: number; cpus: number; checkpoints: boolean; startWithHost: boolean };
  disk: { diskGb: number; ubuntu: string };
  idle: { afterMin: number; then: 'save' | 'shutdown' | 'never'; maxMin?: number; forced?: boolean };
  /** `t3Code`: T3 Code itself; `t3Web` its HTTPS web server (`t3CodeHttps`), which runs only while T3 Code is on;
      `t3ProxyUrl`: the address the user reaches T3 Code at through their own proxy, applied to a running VM at once. */
  services: {
    t3Code: boolean; t3Web: boolean; t3Channel: Channel; t3Patched: boolean; t3AutoApprove: boolean;
    vscodeWeb: boolean; vscodeTunnel: boolean; smb: boolean; mic: boolean; claudeLive: boolean; opencodeWatcher: boolean; t3ProxyUrl: string;
  };
  /** `historyDays`: the days of chat history the VM's backups keep, as text (`30`, `90`, another count the VM holds), or `all`. */
  identity: { gitName: string; gitEmail: string; keepCredentials: boolean; historyDays: string };
  /** The coding agents chosen for the VM. One turned off stays installed but is no longer updated or configured. */
  agents: Record<AgentId, boolean>;
  /** The guest's swap file: `auto` or whole GB 0-128 (`swapSize`). */
  swap: { sizeGb: string };
}

/** `id`: the engine's tool id (claude, codex, opencode, antigravity, t3). `newer`: the engine says a newer version is
    out; without it the versions are compared. `signedIn`: as the VM reported it; undefined or null: not known.
    `lostAt`: a lost sign-in (S36): the VM reported it signed out after it was signed in; its card waits until the
    agent is signed in again or the card is put away. */
export interface Agent { id: string; name: string; version: string; latest: string; installed: boolean; newer?: boolean; signedIn?: boolean | null; lostAt?: string | null }

/** A coding agent's own sign-in on a VM, one at a time: what its terminal shows, as its CLI wrote it (S34).
    key: OpenCode asks for an OpenRouter API key first, nothing runs yet; starting: asked for; running: the CLI shows
    or waits; failed: it ended without signing in (its text says why); stopped: it took too long or was ended. One
    that signed in is gone, and the agent shows as signed in. */
export interface SignIn {
  vmId: string;
  agent: AgentId;
  state: 'key' | 'starting' | 'running' | 'failed' | 'stopped';
  text: string;
  /** The sign-in continues in the browser: this device forwards its redirect to the VM (11.8, "No pasted code"). The
      CLI's text and the reply field stay reachable for the fallback. */
  browser?: boolean;
}

/** Input to a sign-in's terminal: text followed by Enter (empty: Enter alone), or an arrow key for a list. */
export type SignInInput = { text: string } | { key: 'up' | 'down' };
export interface ChildVm { name: string; os: string; left: string; power: Power; shared?: boolean }
/** A forward of this device to a VM; `closable`: this device opened it and can close it. */
export interface Forward { id: string; port: number; label: string; to: 'This device' | 'LAN'; url: string; closable?: boolean; status?: string }
/** `protected`: kept by the retention rule whatever `keep` says (the newest host-requested backup past the horizon). */
export interface Backup { id: string; at: string; kind: 'Scheduled' | 'Requested' | 'Before reinstall' | 'Slot'; size: string; files: number | null; pinned: boolean; protected: boolean }

export interface Vm {
  id: string;
  name: string;
  hostId: string;
  power: Power;
  /** True when the hypervisor holds a saved state for this VM (hardware changes wait until it is powered off). */
  saved?: boolean;
  /** False when the engine cannot tell whether the VM runs (an external machine it cannot reach, a state it could not
      read): it shows as off, but what needs it running is not held back and Start is not offered as the way on. */
  powerKnown?: boolean;
  address: string;
  /** The SSH port on `address`, when it is not 22. */
  sshPort?: number | null;
  os: string;
  installed: string;
  reprovisioned: string;
  /** Construct version of the VM's guest payload. */
  version: string;
  /** What changed since the last reprovision (a project or a settings group); null when nothing waits. */
  changeWaits: string | null;
  settings: VmSettings;
  /** Hardware the VM runs with now; differs from `settings.hw` while a restart is pending. */
  appliedHw: { memGb: number; cpus: number };
  usage: Usage;
  memTotalGb: number;
  diskTotalGb: number;
  /** Current host path of this VM's virtual hard disk, when reported (Hyper-V). */
  diskPath?: string | null;
  agents: Agent[];
  children: ChildVm[];
  projectsOn: string[];
  forwards: Forward[];
  sharing: { vscodeWeb: boolean; smb: boolean; mic: boolean };
  /** VS Code web as the VM last answered (a read or a switch): not applied yet (the VM is off, was not reached, or its unit
      is not where the setting wants it) with why, and the port the guest configured; null before any answer. */
  vscodeWebLive?: { applied: boolean; problem: string | null; port?: number } | null;
  /** The disk size the next reinstall builds and its bounds on this host; undefined until read. */
  diskSize?: { currentGb: number; desiredGb: number; minGb: number; maxGb: number; pending: boolean } | null;
  /** Automatic checkpoints can be switched on this host (Hyper-V); false on Proxmox or an external endpoint; undefined until read. */
  checkpointsSupported?: boolean;
  /** This device's link to the VM: its SSH alias and whether the alias is in the SSH config; null when the device has none. */
  link?: { alias: string; sshConfig: string | null; share: string | null } | null;
  backups: Backup[];
  backupSchedule: { everyH: number; keep: number };
  /** The version Update moves this VM to, as its engine reports it. Undefined: derived from the host and the release. */
  updateTo?: string | null;
  /** Parts of this VM's pages whose route failed, with the error; the rest of the page shows what it has. */
  problems?: Partial<Record<'backups' | 'status' | 'settings' | 'agents' | 'connection', string>>;
}

export interface Profile {
  name: string;
  /** The store's revision this was read at; a save names it so a newer revision is merged, not overwritten. */
  revision?: number;
  /** An open conflict names this profile: an agent in a VM resolves it (S7). */
  conflict?: boolean;
  /** The profile document as the store holds it, with fields this view does not know. */
  doc?: Record<string, unknown>;
  repos: { url: string; directory: string }[];
  sdks: Record<string, string>;
  mcp: { name: string; type: string; command: string; args: string[] }[];
  hostPackages: string[];
  provisionCommands: string[];
  forwards: { port: number; label: string }[];
}

/** What an agent this device started in a VM did with a profile conflict: running, resolved, failed (why) or skipped. */
export interface ConflictDispatch {
  state: 'running' | 'resolved' | 'failed' | 'skipped';
  /** The VM the agent runs in, and its host's name. */
  vm: string;
  host: string;
  message: string | null;
  /** Started by the device on its own for a new conflict, not from the button. */
  automatic: boolean;
}

/** An open profile conflict (design 9.6): the fields in conflict and both sides, for an agent or the user to resolve. */
export interface ProfileConflict {
  id: string;
  profile: string;
  fields: string[];
  /** What both sides started from; null without one. */
  base: Record<string, unknown> | null;
  /** Local: the edit the conflict holds; null when it deleted the profile. */
  ours: Record<string, unknown> | null;
  /** Remote: the profile as the store holds it now; null when it was deleted. */
  theirs: Record<string, unknown> | null;
  /** Every field not in conflict, already merged. */
  merged: Record<string, unknown> | null;
  /** The agent this device last started on it; null when none. */
  dispatch: ConflictDispatch | null;
}

export type JobKind = 'reprovision' | 'reinstall' | 'update' | 'restore' | 'create' | 'move';
export type JobState = 'running' | 'failed' | 'done' | 'stopped';

/** A thread of a VM's T3 Code, as the engine names a repair's: T3 Desktop opens it by these ids, the web UI by its title. */
export interface T3Thread { environmentId: string | null; threadId: string; title: string | null }

/** One line of the repair agent's output: what it says, what the user sent, a note of the guest script, one action of the agent. */
export interface RepairMessage { from: 'agent' | 'user' | 'note' | 'tool'; text: string }
export interface Repair {
  agent: string;
  /** working: it acts on its own; asking: it waits for a reply; done: the engine reports it fixed the cause;
      gave-up: it ended without a fix; stopped: the user or another job on the VM ended it. */
  state: 'working' | 'asking' | 'done' | 'gave-up' | 'stopped';
  messages: RepairMessage[];
  /** The T3 Code thread in the VM the repair runs in (the default): the user follows and answers it in T3 Code.
      Null when the agent runs directly and is answered here. */
  t3Thread: T3Thread | null;
  /** After the end: how it ended and what the engine did with the job. */
  outcome?: string | null;
  /** When this run started (local time, HH:MM), and whether the host started it by itself when the job failed. */
  at: string;
  auto: boolean;
}

export interface Job {
  id: string;
  vmId: string;
  kind: JobKind;
  state: JobState;
  /** What runs now in a few words ("Installing T3"); the bar's label. */
  step: string;
  stepIndex: number;
  stepCount: number;
  /** The whole job, 0 to 100; it never goes back while the job runs. */
  pct: number;
  log: string[];
  error: string | null;
  /** For an update: from and to version. */
  from?: string;
  to?: string;
  /** For an update: 'all' was started by Update everything, 'vm' by "only this VM" (this device stays). */
  scope?: 'all' | 'vm';
  /** The repair agent, started when the job failed or ended with warnings. Null when none ran. */
  repair: Repair | null;
  /** A failed or warned job without a running repair: "Let an agent fix it" starts one. */
  canRepair?: boolean;
  /** A job that succeeded although optional steps failed: their titles. */
  warnings?: string[];
  /** Asked for here and not yet answered by the engine: shown as working at once, nothing to stop yet. */
  pending?: boolean;
}

/** An agent on a VM asks for something only the user can give: a lease of a secret, or a new secret's value. */
export interface VaultRequest {
  id: string;
  kind: 'lease' | 'enter';
  secret: string;
  vmId: string;
  /** The VM and the host as the engine that filed the request names them. */
  vmName: string;
  hostName: string;
  /** The agent's own words: for a lease why it needs it, for enter its description and reason. Shown marked as the agent's. */
  reason: string;
  /** The span the approval covers, when the backend knows it. */
  span: string;
  /** The word on the allow button, from the engine (Approve, Allow once, Delete, ...); empty: Allow. */
  action?: string;
  /** The span the VM asked for, in seconds; the default of the approval's span. Null: the request names none. */
  ttlSeconds?: number | null;
  /** Another app on this device (such as T3 Code Desktop) recently reported showing this request inline. */
  displayedElsewhere?: boolean;
}

/** A file on a VM that still holds secrets after their lease ended, as a scrub found it (agent logs are redacted
    without asking and never listed). It waits for keep, redact or delete and never expires. */
export interface VaultFile {
  /** `engine/id`, as a request's. */
  id: string;
  hostId: string;
  vmId: string;
  /** The VM and the host as the engine that found the file names them. */
  vmName: string;
  hostName: string;
  path: string;
  /** The secrets found in it. */
  secrets: string[];
  type: 'text' | 'sqlite' | 'binary';
  /** Bytes, as the scan found it; 0 when unknown. */
  size: number;
}
export type FileAction = 'keep' | 'redact' | 'delete';

export interface Secret { name: string; note: string; hasUsername: boolean; usedBy: string[]; last: string; auto: boolean }
export interface RevealedSecret { username: string; value: string }
export interface SecretUpdate { username?: string; value?: string }
/** A host's vault mode: `available` holds the vault key and serves approved requests; `locked` waits for a device. */
export interface VaultMode { hostId: string; hostName: string; mode: 'available' | 'locked' | null; problem?: string | null }
export interface Lease { id: string; secret: string; vmName: string; reason: string; left: string }
export interface Device { id: string; name: string; kind: string; added: string; seen: string; me: boolean; revoked: boolean }
/** A phone paired to approve key vault requests on one host (`POST /api/v1/vault/devices`). */
export interface PhoneApprover { id: string; hostId: string; hostName: string; label: string; added: string; seen: string }
/** One-time result of pairing a phone; holds the secret pairing URL only while shown on screen. */
export interface PhonePairingResult {
  hostId: string;
  hostName: string;
  deviceId: string;
  label: string;
  vmName: string | null;
  url: string;
  webUrl: string;
  webUrlSource: string;
  note?: string;
}
export interface VaultEvent { at: string; vmName: string; secret: string; event: string }

export type Pairing =
  /** This device approves: the user enters the code the new device shows. */
  | { state: 'code'; problem?: string }
  | { state: 'showing'; words: string[]; expiresInS: number }
  | { state: 'confirm'; words: string[]; deviceName: string }
  | { state: 'done'; deviceName: string };

/** `hosts`: every engine that served the device; one not yet confirmed keeps serving it until it syncs. */
export interface Revocation { deviceId: string; deviceName: string; hosts: { name: string; confirmed: boolean }[]; rotate: { secret: string; last: string; done: boolean }[] }

/* Host administration */
export interface HostUser {
  name: string;
  role: 'admin' | 'user';
  enabled: boolean;
  maxVms: number;
  hostForwards: 'default' | 'allowed' | 'refused';
  httpsForwards: boolean;
  nested: 'inherit' | 'on' | 'off';
  allowance: {
    childVms: boolean; maxChildren: number; cpu: number | null; ramGb: number | null; diskGb: number | null;
    maxLifetime: string; neverLifetime: boolean; sharing: boolean;
    /** Stored per-user idle timeout limit: null inherits host default, -1 allows Never / no limit, >= 1 caps and defaults new VMs. */
    maxIdleMin?: number | null;
    /** Effective idle timeout cap in minutes (null = no cap / Never allowed). */
    effectiveMaxIdleMin?: number | null;
  };
  primaries: number;
  children: number;
  tokensMonth: string;
  tokens: { id: string; label: string; created: string; lastUsed: string }[];
}
export interface HostVm {
  name: string;
  owner: string;
  role: 'primary' | 'child';
  parent?: string;
  power: Power;
  /** True when the hypervisor holds a saved state for this VM (hardware changes wait until it is powered off). */
  saved?: boolean;
  cpuPct: number;
  memGb: number;
  memMaxGb: number;
  diskGb: number;
  cpus: number;
  network: 'default' | 'relayed' | 'direct';
  address: string;
  lease: string;
  shared: boolean;
  tokensToday: string;
  /** Current host path of this VM's virtual hard disk, when reported (Hyper-V). */
  diskPath?: string | null;
}
/** `id`: the engine's media id; `preparable`: a Windows install image, ready and not yet prepared for unattended installs. */
export interface HostMedia { id?: string; name: string; owner: string; role: string; state: string; size: string; refs: number; created: string; preparable?: boolean }
/** `retry`: the engine retries this failed job (a provision or reinstall). */
export interface HostJob { id: string; kind: string; vm: string; owner: string; state: 'running' | 'failed' | 'done'; phase: string; created: string; retry?: boolean }
export interface AuditEntry { at: string; actor: string; action: string; target: string }
export interface ConfigSection { name: string; json: string; updated: string }
export interface Certificate { subject: string; validUntil: string; daysLeft: number; sha256: string; issuer: string }
/** `budget`: how many activations a MAK may use (null: no budget kept); `notes`: the admin's own words. */
export interface WinKey { id: string; product: string; edition: string; kind: 'Retail' | 'MAK' | 'KMS'; partial: string; used: string; held: boolean; budget?: number | null; notes?: string | null }
export interface WinGuest { name: string; stage: string; activation: 'activated' | 'grace' | 'not activated'; keyId: string | null }
export interface HostUpdate { at: string; from: string; to: string; state: 'done' | 'rolled back' | 'running' | 'failed'; by: string }

export interface Host {
  id: string;
  name: string;
  kind: string;
  version: string;
  /** The host's own update channel, as it names it. */
  channel: string;
  /** The current user administers this host. Only then are the fields below filled. */
  admin: boolean;
  address: string;
  /** Sign-in a new user's client uses here. */
  signIn: 'windows' | 'token';
  vmCount: number;
  health: { hypervisor: string; database: string; media: string; inventory: string };
  capacity: { mode: 'observe' | 'enforce'; ram: [number, number]; cpu: [number, number]; disk: [number, number] };
  users: HostUser[];
  vms: HostVm[];
  media: HostMedia[];
  isos: { name: string; current: boolean; size: string }[];
  winKeys: WinKey[];
  winGuests: WinGuest[];
  jobs: HostJob[];
  audit: AuditEntry[];
  usage: { window: 'today' | 'month' | 'all'; byUser: { user: string; vms: number; tokens: string; cost: string }[]; byVm: { vm: string; owner: string; tokens: string; cost: string }[] };
  config: ConfigSection[];
  cert: Certificate | null;
  updates: HostUpdate[];
  /** Set while the host's own update runs. */
  updating: boolean;
  /** The release this host's own updater offers. Undefined: derived from this device's release. */
  updateTo?: string | null;
  /** Set when the engine could not be read; the host's pages show what they have and this. */
  problem?: string | null;
  /** A solo host (the engine on the user's own PC): whether other devices on the LAN reach it. Undefined elsewhere. */
  lan?: boolean;
  /** Admin only: the repair agent starts by itself when a job fails or finishes with warnings (`repair.auto`). Undefined: not read. */
  repairAuto?: boolean;
  /** Admin only: the repair runs in Construct's chat instead of a T3 Code thread in the VM (`repair.chat`). Undefined: not read. */
  repairChat?: boolean;
  /** Admin only: default directory for new VMs' virtual hard disks (`storage.vmStorageRoot`); null = Hyper-V default. */
  vmStorageRoot?: string | null;
  /** True when this host supports setting a VM disk path and moving VM disks (Hyper-V). */
  storageMoveSupported?: boolean;
}

/** Shown once after adding a user: what that user's client needs. */
export interface NewUserHandout { hostId: string; user: string; address: string; token: string | null }

export interface Part { name: string; version: string; to: string | null; note: 'admin' | 'channel' | null }

/** A run of "update everything" as the agent reports it: each part (this device, a host, the user's VMs on a host) and its state. */
export interface Everything {
  running: boolean;
  parts: { part: 'device' | 'engine' | 'vms'; name: string; state: 'pending' | 'running' | 'done' | 'skipped' | 'failed'; detail: string | null }[];
}

export interface Prefs {
  channel: Channel;
  theme: ThemeMode;
  scheme: Scheme;
  autoUpdate: boolean;
  startWithOs: boolean;
  notifications: boolean;
  /** The microphone passthrough's capture device (`construct.micDevice`), or null for the system default. */
  micDevice?: string | null;
}

/** A capture device this device's microphone passthrough can record from. */
export interface Microphone { id: string; name: string; isDefault: boolean }

/** What happens to the VM's data at a reinstall: a new backup restored (`save`), a stored one restored (`existing`), or nothing kept (`wipe`). */
export type ReinstallBackup = { mode: 'save' } | { mode: 'existing'; backupId: string } | { mode: 'wipe' };

/** Secrets a VM still has to scrub after their lease ended: names only, never values. */
export interface PendingScrub { hostId: string; vm: string; count: number; names: string[]; since: string; delivered: boolean }

/** What a push to an upstream config repo did, per profile: pushed, up-to-date, conflict (left out) or missing. */
export interface UpstreamPushResult { branch: string; commit: string | null; results: { profile: string; path: string; state: string; message?: string | null }[] }

/** The one-time upgrade's steps in their order: the engine on this PC, the recovery code, the old programs
    closed, the conversion. Once it is converted the normal screens show at once (R9). */
export type UpgradeStep = 'engine' | 'recovery' | 'close' | 'convert';
export interface Upgrade {
  /** The step the dialog is at, as the agent reports it: the first one not done. */
  step: UpgradeStep;
  /** The step runs now. */
  running: boolean;
  /** The current step failed with this; it shows in place with Retry. */
  error: string | null;
  /** Step `recovery`: the code, shown once until the user confirmed it was kept; it is kept nowhere else. */
  code: string[] | null;
  /** Step `close`: the programs that still have the old files open. */
  writers: string[];
  /** Step `convert`: each item the converter copies; `count` is its few words, `pct` how far a long one is (a VM's reprovision). */
  items: { id: string; name: string; state: 'done' | 'running' | 'waiting' | 'skipped' | 'failed'; count: string; pct: number }[];
  /** What the old install holds; `stayOld` are the VMs whose host runs the old Construct and does not move along (R1). */
  found: { vms: string[]; stayOld: string[]; profiles: number; vault: boolean } | null;
  /** Step `convert`: shared hosts that still run the old Construct; their admin updates them from the host page. */
  oldHosts: string[];
  /** Step `engine`: Windows must restart to turn on Hyper-V (the line to show), until the user chose later. */
  restart: string | null;
  /** While the engine or the conversion step runs: its one bar, a percentage and a few words (R2, R7). */
  progress: { pct: number; label: string } | null;
}

/** Parts of the product the backend cannot serve yet. The screens show such a part as not available. */
export type Feature =
  | 'vault' | 'repair-chat' | 'forwards' | 'sharing' | 'projects' | 'agents' | 'open' | 'console'
  | 'vm-password' | 'vm-services' | 'vm-disk' | 'vm-boot' | 'reinstall' | 'restore' | 'device-update'
  | 'channel' | 'os-prefs' | 'windows-sign-in' | 'export-code' | 'code-reveal' | 'vm-token' | 'host-retry'
  | 'take-back' | 'project-on' | 'approval-span' | 'agent-update' | 'notifications' | 'log' | 'vm-history' | 't3-proxy';

/** First run of a device with no identity yet (11.6): set up the account, pair, or recover; then create a VM. */
export interface FirstRun {
  step: 'start' | 'code' | 'pairing';
  /** The engine the agent found on this machine, offered as the address. */
  localAddress: string | null;
  /** Where the account can start on this PC: `setup` installs the engine here (one admin prompt), `known` uses the
      engine this PC's agent already set up; null where the device cannot host one or another engine runs here. */
  thisPc: 'setup' | 'known' | null;
  /** Setting up this PC's engine needs Windows to restart first (the line to show), until the user chose later. */
  restart: string | null;
  /** While a call runs. */
  busy: boolean;
  problem: string | null;
  /** Step `code`: the recovery code, shown once; gone after Continue. */
  code: string[] | null;
  /** Step `code`: the account the code recovers. */
  account?: string | null;
  /** Step `pairing`: the code the approving device enters, and the words both show. */
  pairing: { code: string; words: string[]; expiresAt: string } | null;
  /** While this PC's engine is set up: its one bar (R2). */
  progress?: { pct: number; label: string } | null;
}

export interface FirstRunRequest {
  how: 'setup' | 'pair' | 'recover';
  /** `this-pc`: a new account on the engine of this PC (set up first where needed); the address and sign-in are not used. */
  where?: 'this-pc' | 'remote';
  address: string;
  deviceName: string;
  /** setup: the user's sign-in at the engine: a token, or Windows sign-in where this device offers it. */
  token?: string;
  signIn?: 'windows' | 'token';
  /** recover: the account and the recovery code. */
  account?: string;
  code?: string;
  /** The fingerprint the user confirmed for `address`; not needed for this machine's own engine. */
  pin?: string;
}

export interface State {
  /** `sshKey`: this device's SSH public key; `can`: what this device's platform offers (undefined: all). */
  device: { name: string; sshKey?: string | null; can?: { mic: boolean; share: boolean; startWithOs: boolean } };
  version: string;
  /** A newer release on this device's channel, or null. */
  release: string | null;
  vms: Vm[];
  hosts: Host[];
  projects: Profile[];
  /** The open profile conflicts with both sides, and what an agent started on each did; undefined before the first read. */
  conflicts?: ProfileConflict[];
  /** True while a profile sync pass (the Sync button) runs. */
  syncing?: boolean;
  sync: { when: string; remote: string; rev: string };
  jobs: Job[];
  vaultRequests: VaultRequest[];
  /** Files on the user's VMs that still hold a secret, oldest first: they ask like a vault request, one card per VM. */
  vaultFiles: VaultFile[];
  secrets: Secret[];
  leases: Lease[];
  devices: Device[];
  /** Paired phone approvers across hosts (vault approval page tokens; never hold account keys). */
  phoneApprovers: PhoneApprover[];
  history: VaultEvent[];
  /** The vault mode of each host; empty where the backend has none. */
  vaultModes: VaultMode[];
  /** Parts of the vault and projects whose route failed, with the error; each shows on its own page. */
  problems: Partial<Record<'secrets' | 'requests' | 'history' | 'projects' | 'conflicts', string>>;
  pairing: Pairing | null;
  revocation: Revocation | null;
  handout: NewUserHandout | null;
  prefs: Prefs;
  upgrade: Upgrade | null;
  /** After the move: what it says the user should know, a card until put away (R9); never a gate. */
  movedNotes?: string[];
  /** A short message from the last action, shown as a toast. Each new one has a new id. */
  notice: { id: number; text: string } | null;
  /** Why the last create did not start, shown on the create page where it was asked; null once another starts. */
  createError?: string | null;
  /** Parts not available from this backend. */
  na: Feature[];
  /** Set while this device has no identity: the first-run screen stands in for everything else. */
  firstRun: FirstRun | null;
  /** The last "update everything" run since this device started; null before one. */
  everything?: Everything | null;
  /** The coding agent sign-in this device started, while it runs or after it failed; null otherwise. */
  signIn?: SignIn | null;
  /** Upstream config repos shared profiles come from (design 9.7); null when none is linked. */
  upstream?: Upstream | null;
  /** Secrets the user's VMs still have to scrub, per VM and host; undefined where no host could say. */
  scrubs?: PendingScrub[];
  /** True while the first read from the agent and its engines has not produced VMs or finished yet. */
  loading?: boolean;
  /** True when the one-time automatic-update discovery tooltip is eligible to show off the Update button. */
  autoUpdateTip?: boolean;
}

/** The linked upstream config repos as the last refresh found them. */
export interface Upstream {
  repos: UpstreamRepo[];
  /** When the last refresh ended (HH:MM, this device's time); null before one. */
  when: string | null;
  running: boolean;
  /** The first thing that needs a look (a repo that was not read, a file in conflict or refused), or null. */
  problem: string | null;
}

export interface UpstreamRepo {
  id: string;
  /** Shown without user info. */
  url: string;
  ref?: string | null;
  error?: string | null;
  /** Tracked profiles and how each stands: up-to-date, merged, conflict, waiting, removed-upstream, invalid, refused, dropped, pending, failed. */
  files: { profile: string; path?: string; state: string; message?: string | null }[];
}

/** One profile file discovered in an upstream config repo. */
export interface UpstreamAvailableFile {
  path: string;
  name: string;
  tracked: boolean;
  trackedAs: string | null;
  existsLocally: boolean;
  valid: boolean;
  error: string | null;
}

/** Profile files discovered in one linked upstream config repo. */
export interface UpstreamRepoFiles {
  id: string;
  url: string;
  ref: string | null;
  commit: string;
  files: UpstreamAvailableFile[];
}

/** Per-file outcome of importing selected profiles from a linked upstream config repo. */
export interface UpstreamImportResult {
  id: string;
  url: string;
  commit: string;
  results: { profile: string; path: string; state: string; message: string | null }[];
}

export type SettingsPatch = { [K in keyof VmSettings]?: Partial<VmSettings[K]> };

export interface CreateVmRequest {
  where: 'local' | 'remote';
  name: string;
  hostAddress?: string;
  signIn?: 'windows' | 'token';
  token?: string;
  /** remote: the certificate fingerprint the user confirmed for `hostAddress` (from `probeHost`). */
  pin?: string;
  /** The coding agents to install; undefined: the default ones. */
  agents?: AgentId[];
}

/** What a host presents before it is added: its address as the agent reads it and its certificate's fingerprint. */
export interface HostProbe {
  url: string;
  pin: string;
  /** Already added; nothing to confirm. */
  known: boolean;
}

/** A VM's token usage per window, as its engine counts it. `raw`: the engine's answers, for the export. */
export interface VmUsage {
  windows: Record<'today' | 'month' | 'all', { tokens: string; cost: string } | null>;
  raw: Record<string, unknown>;
}

/** A host to add: its address and the fingerprint the user confirmed, and the sign-in there. */
export interface AddHostRequest { address: string; pin: string; signIn: 'windows' | 'token'; token?: string }

/** An admin's controls of one VM. A part is null when the engine does not offer it for this VM (or the read failed). */
export interface HostVmAdmin {
  /** Per-VM delegation overrides; null fields follow the owner's allowance (`effective`). The lifetime shows in hours
      (`maxChildLifetimeHours`, rounded to 0.1); `maxChildLifetimeSeconds` is the stored value, kept as it is unless the
      hours are changed. */
  overrides: {
    allowChildCreation: boolean | null; maxRetainedChildren: number | null; maxChildLifetimeHours: number | null; maxChildLifetimeSeconds: number | null;
    allowNeverLifetime: boolean | null; allowSharing: boolean | null;
    effective: { allowChildCreation: boolean; maxRetainedChildren: number; maxChildLifetimeHours: number | null; allowNeverLifetime: boolean; allowSharing: boolean };
  } | null;
  /** The VM's own address (Proxmox): the static IPv4 with prefix the admin set (`address`, empty is DHCP), its gateway and
      DNS servers; `applied` is the address the VM has now (DHCP's or the static one), shown only. */
  network: { address: string; applied: string; gateway: string; dns: string[]; maySetAddress: boolean; pending: boolean; appliesOn: string } | null;
  /** The VM's memory floor in GB; null follows the host's. */
  memoryFloor: { minimumGb: number | null; effectiveMb: number | null; source: string; mayEdit: boolean } | null;
  nested: { desired: boolean; current: boolean; pending: boolean; selectable: boolean; appliesOn: string } | null;
  idle: { timeoutMinutes: number; action: 'save' | 'shutdown' | 'off'; maxTimeoutMinutes: number; forced: boolean } | null;
  problems: string[];
}
export type HostVmAdminPatch =
  | { part: 'overrides'; value: Omit<NonNullable<HostVmAdmin['overrides']>, 'effective'> | null }
  | { part: 'network'; value: { address: string; gateway: string; dns: string[] } }
  | { part: 'memoryFloor'; value: number | null }
  | { part: 'nested'; value: boolean }
  | { part: 'idle'; value: { timeoutMinutes: number; action: 'save' | 'shutdown' | 'off' } };

/** How a profile save ended. */
export type ProfileSave = { ok: true; text: string } | { ok: false; changed: boolean; text: string };

export interface Backend {
  snapshot(): State;
  /** Calls `fn` after every change; returns the unsubscribe function. */
  subscribe(fn: () => void): () => void;

  /* VM */
  /** T3 Code opens the patched desktop app where Construct installed one, else the web UI. With `thread` (a repair's)
      the desktop app opens on that thread; the web UI opens as it is and the notice names the thread. */
  open(vmId: string, what: Open, thread?: T3Thread): void;
  /** A one-time pairing link for T3 Code on another machine (ten minutes); it is copied, never opened. */
  t3Link(vmId: string): Promise<string>;
  /** Open a forwarded port in the browser. */
  openForward(vmId: string, port: number): void;
  /** Opens the browser console of the VM itself (`child` omitted) or of one of its child VMs. */
  openConsole(vmId: string, child?: string): void;
  /** Deletes one of this primary VM's child VMs. */
  deleteChild(vmId: string, child: string): void;
  /** Deletes the user's own VM with everything on it; its child VMs go with it. */
  deleteVm(vmId: string): void;
  /** The VM's token usage: today, this month and all time, read when asked. */
  vmUsage(vmId: string): Promise<VmUsage>;
  /** Saves the VM's usage of every window as a JSON file. */
  exportVmUsage(vmId: string): void;
  /** Starts or shuts down a child VM owned by this primary VM. */
  childPower(vmId: string, child: string, on: boolean): void;
  setVmPassword(vmId: string, password: string): void;
  power(vmId: string, on: boolean): void;
  restart(vmId: string): void;
  reprovision(vmId: string): void;
  /** `backup` says what is kept: a new backup restored afterwards (the default), a stored one, or nothing. */
  reinstall(vmId: string, freshImage: boolean, backup?: ReinstallBackup): void;
  /** Updates everything the user owns: this device, hosts they administer, their own VMs. */
  updateEverything(): void;
  /** The secondary choice: update only this VM's payload and reprovision it. */
  updateVm(vmId: string): void;
  stopJob(jobId: string): void;
  retryJob(jobId: string): void;
  /** Starts the repair agent on a failed or warned job ("Let an agent fix it"). */
  startRepair(jobId: string): void;
  /** Sends one reply while the repair agent waits for one. */
  replyRepair(jobId: string, text: string): void;
  stopRepair(jobId: string): void;
  dismissJob(jobId: string): void;
  /** Hardware changes ask restart now or later; `when` says which. Other groups save at once. */
  saveSettings(vmId: string, patch: SettingsPatch, when?: 'now' | 'later'): void;
  /** Updates one coding agent (by tool id), or every coding agent that is behind when omitted, without reprovisioning. */
  updateAgents(vmId: string, agent?: string): void;
  /** Starts a coding agent's own sign-in on the VM; one that runs ends. Where this device can, the sign-in returns
      from the browser without a pasted code. OpenCode first asks for an OpenRouter API key (`signInWithKey`);
      `list` starts OpenCode's own list of providers instead. */
  signIn(vmId: string, agent: AgentId, how?: 'list'): void;
  /** OpenCode's sign-in with an OpenRouter API key: the key goes to OpenCode's prompt as a secret and is kept nowhere. */
  signInWithKey(vmId: string, key: string): void;
  /** Puts a lost sign-in's card away; it comes back only when the agent was signed in and lost again. */
  dismissSignInNotice(vmId: string, agent: AgentId): void;
  /** Types into the running sign-in's terminal. */
  signInInput(input: SignInInput): void;
  /** Ends the running sign-in, or puts away one that failed. */
  closeSignIn(): void;
  setProjectOn(vmId: string, project: string, on: boolean): void;
  /** Saves a profile document; `revision` is the one the editor read. Changed: the profile was reloaded. */
  saveProfile(name: string, doc: Record<string, unknown>, revision: number | undefined): Promise<ProfileSave>;
  addProject(name: string): void;
  /** Deletes a project profile from the account; VMs that use it keep what it installed. */
  deleteProfile(name: string): void;
  /** Syncs profiles now: every host in the account's store reads its VMs' folders, this device syncs VMs on other hosts
      and refreshes the upstream config repos; the notice says how it went. */
  syncProjects(): void;
  /** Starts the agent of a running primary VM on an open conflict: the one given, else the device picks one. */
  dispatchConflict(id: string, vmId?: string): void;
  /** Resolves an open conflict with this profile (keep local, take remote, or an edited one), or with null in favour of
      the deletion (keep a local deletion, take a remote one). */
  resolveConflict(id: string, profile: Record<string, unknown> | null): Promise<ProfileSave>;
  /** Fetches the upstream config repos now; their changes are merged into the shared profiles. */
  refreshUpstream(): void;
  /** Links an upstream config repo by URL (optional branch/ref) and returns the profile files found in it. */
  addUpstreamRepo(url: string, ref?: string): Promise<UpstreamRepoFiles>;
  /** Fetches an already-linked upstream config repo and returns the profile files found in it. */
  listUpstreamFiles(id: string): Promise<UpstreamRepoFiles>;
  /** Imports selected files from a linked upstream config repo (optional rename via `as`). */
  importUpstreamFiles(id: string, files: { path: string; as?: string }[]): Promise<UpstreamImportResult>;
  /** Unlinks an upstream config repo; already-imported profiles stay in the account. */
  removeUpstreamRepo(id: string): Promise<void>;
  /** Publishes the account's version of the repo's tracked profiles (all, or `profiles`) as one commit, never forced. */
  pushUpstream(id: string, profiles?: string[], message?: string): Promise<UpstreamPushResult>;
  closeForward(vmId: string, forwardId: string): void;
  /** This device's SSH config: write the VM's `Host` alias again, or remove it. */
  setSshAlias(vmId: string, on: boolean): void;
  setSharing(vmId: string, key: keyof Vm['sharing'], on: boolean): void;
  backupNow(vmId: string): void;
  restoreBackup(vmId: string, backupId: string): void;
  /** Saves a stored backup as a file on this PC (the agent's save dialog; the agent streams it, it never passes the page). */
  saveBackupFile(vmId: string, backupId: string): void;
  /** Restores a backup file from this PC into the VM (the agent's open dialog). */
  restoreBackupFile(vmId: string): void;
  deleteBackup(vmId: string, backupId: string): void;
  pinBackup(vmId: string, backupId: string, pinned: boolean): void;
  setBackupSchedule(vmId: string, schedule: Partial<Vm['backupSchedule']>): void;
  /** Returns the new VM's id, or null when nothing was started. */
  createVm(req: CreateVmRequest): string | null;
  /** Reads the certificate a host presents, for the user to confirm before it is added. */
  probeHost(address: string): Promise<HostProbe>;

  /* Key vault */
  /** `ttlSeconds`: the span the user chose; undefined keeps the span the VM asked for. */
  answerLease(requestId: string, allow: boolean, ttlSeconds?: number): void;
  /** `value` null declines the request. */
  enterSecret(requestId: string, value: string | null, username?: string): void;
  /** Keep leaves the file as it is; redact replaces the secrets in it, delete removes it, on the VM's next scrub.
      Resolves true once the engine has the answer (or had one already), false when it failed and the file is back. */
  answerFile(fileId: string, action: FileAction): Promise<boolean>;
  addSecret(name: string, note: string, value: string, username?: string): void;
  /** Changes a secret's username and/or value; omitted fields keep what they were, empty username clears it. */
  updateSecret(name: string, change: SecretUpdate): void;
  /** The username and value, for the page to show for a moment; the backend keeps no copy. */
  revealSecret(name: string): Promise<RevealedSecret>;
  deleteSecret(name: string): void;
  setVaultMode(hostId: string, mode: 'available' | 'locked'): void;
  setAutoApprove(name: string, on: boolean): void;
  takeBack(leaseId: string): void;
  /** Stops waiting for a VM's pending scrubs: copies of those secrets may stay on it. */
  forgetScrubs(hostId: string, vm: string): void;
  startPairing(): void;
  /** On the approving device: the code the new device shows. */
  enterPairingCode(code: string): void;
  confirmPairing(accept: boolean): void;
  cancelPairing(): void;
  revokeDevice(deviceId: string): void;
  /** Pairs a phone approver on one host and optionally appends a one-time T3 Code pairing link for a VM on that host. */
  pairPhone(hostId: string, label: string, vmId?: string | null): Promise<PhonePairingResult>;
  /** Revokes a phone approver on its host (`DELETE /api/v1/vault/devices/{id}`). */
  revokePhone(hostId: string, deviceId: string): void;
  /** The page of a revoked device: the secrets it could read, to rotate. */
  openRevocation(deviceId: string): void;
  markRotated(secret: string): void;
  closeRevocation(): void;

  /* Hosts */
  /** Adds a host with the fingerprint the user confirmed (`probeHost`). */
  addHost(req: AddHostRequest): Promise<void>;
  /** Removes a host from this device: its VMs stay where they are. */
  removeHost(hostId: string): void;
  updateHost(hostId: string): void;
  updateHostVms(hostId: string): void;
  /** A solo host: let devices on the LAN reach it (before a second device pairs). */
  setLanAccess(hostId: string, on: boolean): void;
  /** The host setting `repair.auto`: the repair agent starts by itself when a job fails or finishes with warnings. */
  setRepairAuto(hostId: string, on: boolean): void;
  /** The host setting `repair.chat`: the repair runs in Construct's chat instead of a T3 Code thread in the VM. */
  setRepairChat(hostId: string, on: boolean): void;
  /** Sets the host's default VM disk directory (`storage.vmStorageRoot`; null resets to Hyper-V default), optionally moving all existing VMs there too. */
  setHostStoragePath(hostId: string, path: string | null, moveAllVms?: boolean): void;
  /** Moves one VM's virtual hard disk to `destinationPath` (null = host's current default directory). */
  moveVmStorage(hostId: string, vmName: string, destinationPath: string | null): void;
  addUser(hostId: string, user: { name: string; role: 'admin' | 'user'; maxVms: number; hostForwards: HostUser['hostForwards'] }): void;
  saveUser(hostId: string, user: HostUser): void;
  removeUser(hostId: string, name: string): void;
  issueToken(hostId: string, user: string, label: string): void;
  revokeToken(hostId: string, user: string, tokenId: string): void;
  closeHandout(): void;
  hostVmAction(hostId: string, vm: string, action: 'start' | 'restart' | 'shutdown' | 'delete' | 'console' | 'rotate-token' | 'toggle-shared' | 'renew-lease'): void;
  saveHostVm(hostId: string, vm: string, patch: Partial<Pick<HostVm, 'cpus' | 'memMaxGb' | 'network'>>): void;
  /** An admin's controls of one VM on a host (overrides, static address, memory floor, nested, idle policy), read when opened. */
  hostVmAdmin(hostId: string, vm: string): Promise<HostVmAdmin>;
  /** Saves one part of `hostVmAdmin`; resolves with the part as the engine now holds it. */
  saveHostVmAdmin(hostId: string, vm: string, patch: HostVmAdminPatch): Promise<HostVmAdmin>;
  /** Reads the host's inventory of VMs and disks again (`GET /host/capacity?refresh=true`). */
  reinventory(hostId: string): void;
  /** Prepares a Windows install image for unattended installs. */
  prepareWindows(hostId: string, mediaId: string): void;
  deleteMedia(hostId: string, name: string): void;
  cleanupMedia(hostId: string): void;
  acquireWindows(hostId: string, product: string, edition: string, language: string): void;
  addWinKey(hostId: string, key: Omit<WinKey, 'id' | 'partial' | 'used' | 'held'> & { key: string }): void;
  removeWinKey(hostId: string, id: string): void;
  assignWinKey(hostId: string, guest: string, keyId: string): void;
  activateWindows(hostId: string, guest: string): void;
  cancelHostJob(hostId: string, jobId: string): void;
  retryHostJob(hostId: string, jobId: string): void;
  setUsageWindow(hostId: string, window: Host['usage']['window']): void;
  /** Returns an error message for invalid JSON, else null. */
  saveConfig(hostId: string, section: string, json: string): string | null;
  installCertificate(hostId: string, pem: string): void;
  /** Installs a PKCS #12 certificate (`.pfx`, base64) with its password. */
  installPfx(hostId: string, pfxBase64: string, password: string): void;
  removeCertificate(hostId: string): void;

  /* This device and Construct */
  setPrefs(patch: Partial<Prefs>): void;
  /** Permanently dismisses the one-time automatic-update discovery tooltip without changing preferences. */
  dismissAutoUpdateTip(): void;
  /** Enables automatic updates and permanently dismisses the one-time discovery tooltip. */
  enableAutoUpdateFromTip(): void;
  /** The recovery code to show in place. A backend with `code-reveal` in `na` issues a new one instead. */
  showRecoveryCode(): string[] | Promise<string[]>;
  /** The recovery code shown on screen, kept: as a text file this device's save dialog writes, or on paper. */
  exportRecoveryCode(how: 'file' | 'print', code: string[], account?: string | null): void;
  /** The capture devices the microphone passthrough can use; empty where this device has none. */
  microphones(): Promise<Microphone[]>;
  openLog(): void;
  /** The one-time upgrade: runs the current step again or goes on from it; the backend decides which step that is.
      `deviceName` names this device at the recovery step. */
  upgradeNext(input?: { deviceName?: string }): void;
  /** Puts the move's notes away; they are not shown again. */
  readMovedNotes(): void;
  /** First run: set up, pair or recover. */
  firstRunStart(req: FirstRunRequest): void;
  /** First run: the recovery code is stored, or the pairing is cancelled; go on. */
  firstRunNext(): void;
  /** Windows must restart to turn on Hyper-V: restart it now (the agent does), or later (the line goes away; the step is
      there again to continue). */
  restartForEngine(now: boolean): void;
}
