import type { components as E } from '../generated/engine';
import type { components as A } from '../generated/agent';
import { AGENTS, agentSwitches, DEFAULT_AGENTS } from '../../model/settings';
import type { Agent, Backup, ConflictDispatch, Device, Everything, Forward, Host, HostJob, HostUpdate, HostUser, HostVm, HostVmAdmin, Job, JobKind, Lease, PhoneApprover, Power, Profile, ProfileConflict, Repair, RepairMessage, Secret, SettingsPatch, State, Upgrade, Upstream, VaultEvent, VaultFile, VaultRequest, Vm, VmSettings, VmUsage, WinGuest, WinKey } from '../types';

/* From what the agent and the engines report to the pieces of `State`. Pure functions, no I/O: each takes
   the responses it needs and leaves out what they do not say. */

export type VmResponse = E['schemas']['VmResponse'];
export type JobResponse = E['schemas']['JobResponse'];
export type JobProgress = E['schemas']['JobProgressResponse'];
export type ProvisionStatus = E['schemas']['ProvisionStatusResponse'];
export type VmUpdateStatus = E['schemas']['VmUpdateStatusResponse'];
export type BackupSummary = E['schemas']['BackupSummaryResponse'];
export type BackupSettings = E['schemas']['BackupSettingsResponse'];
export type WhoAmI = E['schemas']['WhoAmIResponse'];
export type Health = E['schemas']['HealthResponse'];
export type UserDetail = E['schemas']['UserDetailResponse'];
export type TokenSummary = E['schemas']['UserTokenSummaryResponse'];
export type AuditEntry = E['schemas']['AuditResponse'];
export type MediaItem = E['schemas']['MediaItemResponse'];
export type UsageSummary = E['schemas']['TokenUsageSummary'];
export type HttpsStatus = E['schemas']['HttpsStatusResponse'];
export type HostUpdateStatus = E['schemas']['HostUpdateStatusResponse'];
export type EngineView = A['schemas']['EngineView'];
export type DeviceItem = A['schemas']['DeviceListItem'];
export type VaultDeviceItem = E['schemas']['VaultDeviceResponse'];
export type SecretView = A['schemas']['SecretView'];
export type SecretHistoryItem = A['schemas']['SecretHistoryItem'];
export type ApprovalItem = A['schemas']['VaultApprovalItem'];
export type EntryRequestItem = A['schemas']['VaultEntryRequestItem'];
export type VaultFileItem = A['schemas']['VaultFileItem'];
export type ProfileResponse = E['schemas']['ProfileResponse'];
export type ProfileConflictResponse = E['schemas']['ProfileConflictResponse'];
export type ConflictDispatchStatus = A['schemas']['ConflictDispatchStatus'];
export type DesiredResponse = E['schemas']['VmDesiredStateResponse'];
export type DesiredState = E['schemas']['VmDesiredState'];
export type ProvisionSettings = E['schemas']['ProvisionSettings'];
export type AgentsResponse = E['schemas']['VmAgentsResponse'];
export type AgentSignIn = E['schemas']['AgentSignInResponse'];
export type HostStatus = E['schemas']['HostStatusResponse'];
export type HostConfig = E['schemas']['HostConfigResponse'];
export type HostWindows = E['schemas']['HostWindowsResponse'];
export type HostCapabilities = E['schemas']['HostCapabilitiesResponse'];
export type IsoCatalog = E['schemas']['IsoCatalogResponse'];
export type ConnectionView = A['schemas']['ConnectionView'];
export type VmOverrides = E['schemas']['VmOverridesResponse'];
export type VmNetworkView = E['schemas']['VmNetworkSettingsView'];
export type MemoryFloorView = E['schemas']['PrimaryMemoryFloorView'];
export type NestedView = E['schemas']['VmNestedResponse'];
export type VmBoot = E['schemas']['VmBootResponse'];
export type VmDisk = E['schemas']['VmDiskResponse'];
export type VmVsCodeWeb = E['schemas']['VmVsCodeWebResponse'];
export type PendingScrubView = E['schemas']['VaultPendingScrubView'];
export type IdlePolicyView = E['schemas']['IdlePolicyResponse'];
export type EverythingView = A['schemas']['EverythingView'];

/** `2026-11-13T19:18:40.85+00:00` → `2026-11-13 19:18` (UTC, as the engine stores it). */
export function when(iso: string | null | undefined): string {
  if (!iso) return '–';
  const d = new Date(iso);
  if (isNaN(d.getTime()) || d.getUTCFullYear() < 2000) return '–';
  return d.toISOString().slice(0, 16).replace('T', ' ');
}

export function bytes(n: number | null | undefined): string {
  if (n === null || n === undefined) return '–';
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)} GB`;
  if (n >= 1e6) return `${Math.round(n / 1e6)} MB`;
  return `${Math.round(n / 1e3)} kB`;
}

const GB = 1024 ** 3;
const gb = (n: number | null | undefined) => (n === null || n === undefined ? null : Math.round((n / GB) * 10) / 10);

export function power(state: VmResponse['state']): Power {
  return state === 'running' ? 'on' : 'off';
}

export const vmKey = (engine: string, name: string) => `${engine}/${name}`;
export const jobKey = (engine: string, id: string) => `${engine}|${id}`;
export function splitJobKey(key: string): [string, string] {
  const i = key.indexOf('|');
  return [key.slice(0, i), key.slice(i + 1)];
}

/** Applied commit, short, as the VM's version; the engine reports no version name per VM. */
export const shortCommit = (c: string | null | undefined) => (c ? c.slice(0, 7) : '–');

export function hostVersion(h: Health | null): string {
  return h?.packageVersion ?? (h?.commit ? shortCommit(h.commit) : '–');
}

export interface VmParts {
  status?: ProvisionStatus | null;
  update?: VmUpdateStatus | null;
  backups?: BackupSummary[] | null;
  backupSettings?: BackupSettings | null;
  desired?: DesiredResponse | null;
  agents?: AgentsResponse | null;
  /** Read once per VM (the boot answer asks the hypervisor) and again after a save. */
  disk?: VmDisk | null;
  boot?: VmBoot | null;
  /** The last answer to a VS Code web switch. */
  vscodeWeb?: VmVsCodeWeb | null;
  problems?: Vm['problems'];
}

/* A VM's settings that live in its desired state (7.5): the engine's ProvisionSettings, which the guest reads
   as `true`/`false` strings; null keeps the guest's own default, shown here as that default. Each switch is its own
   field: T3 Code (`t3Code`) and its HTTPS web server (`t3CodeHttps`) are saved apart, so turning one off never
   changes the other (the page holds the web server's switch while T3 Code is off). */
type Toggle = 't3Code' | 't3Web' | 't3Patched' | 't3AutoApprove' | 'vscodeWeb' | 'vscodeTunnel' | 'smb' | 'mic' | 'claudeLive' | 'opencodeWatcher';
const SERVICES: [Toggle, keyof ProvisionSettings, boolean][] = [
  ['t3Code', 't3Code', true], ['t3Web', 't3CodeHttps', true], ['t3Patched', 't3CodePatched', false], ['t3AutoApprove', 't3CodeAutoApprove', false],
  ['vscodeWeb', 'vsCodeServeWeb', true], ['vscodeTunnel', 'vsCodeTunnel', false], ['smb', 'smbShare', true],
  ['mic', 'micPassthrough', false], ['claudeLive', 'claudePartialStreaming', true], ['opencodeWatcher', 'openCodeBackgroundWatcher', false],
];
const flag = (v: unknown, d: boolean) => (v === 'true' || v === true ? true : v === 'false' || v === false ? false : d);

function services(p: ProvisionSettings | null | undefined): VmSettings['services'] {
  const out = { t3Channel: p?.t3CodeChannel === 'nightly' ? 'nightly' : 'stable', t3ProxyUrl: p?.t3CodeProxyUrl ?? '' } as VmSettings['services'];
  for (const [k, f, d] of SERVICES) out[k] = flag(p?.[f], d);
  return out;
}

export const PROXY_URL_ERROR = 'Enter an http(s) address without a path, query or fragment, e.g. https://t3.example.net:8443, or leave it empty.';

/** The T3 Code proxy address in the form the engine and `construct config set t3-proxy-url` store it: an http(s)
    origin (host name, IPv4 or bracketed IPv6, optional port 1-65535), one trailing slash dropped; only an empty value
    removes it (""), a lone "/" is not one. Null when it is not one. */
export function normalizeProxyUrl(value: string): string | null {
  let v = value.replace(/^[ \t\n\r\f\v]+|[ \t\n\r\f\v]+$/g, '');
  if (v === '') return '';
  if (v.endsWith('/')) v = v.slice(0, -1);
  const m = /^https?:\/\/(?:[A-Za-z0-9._-]+|\[([0-9A-Fa-f:.]+)\])(?::(\d{1,5}))?$/.exec(v);
  if (!m || (m[1] !== undefined && !isIpv6(m[1])) || (m[2] !== undefined && (Number(m[2]) < 1 || Number(m[2]) > 65535))) return null;
  return v;
}

const hexGroups = (text: string, min: number, max: number) => {
  if (text === '') return min === 0;
  const groups = text.split(':');
  return groups.length >= min && groups.length <= max && groups.every(g => /^[0-9A-Fa-f]{1,4}$/.test(g));
};

/** An IPv6 address as it goes between brackets: eight groups, or fewer around one "::", the last 32 bits optionally as
    dotted IPv4 (the rule of the engine's IPAddress parse and the guest's `construct config`). */
export function isIpv6(text: string): boolean {
  let a = text;
  let groups = 8;
  if (!/^[0-9A-Fa-f:.]+$/.test(a) || !a.includes(':')) return false;
  if (a.includes('.')) {
    const tail = a.slice(a.lastIndexOf(':') + 1);
    const parts = tail.split('.');
    if (parts.length !== 4 || !parts.every(p => /^(?:0|[1-9]\d{0,2})$/.test(p) && Number(p) <= 255)) return false;
    const head = a.slice(0, a.length - tail.length);
    a = head.endsWith('::') ? head : head.slice(0, -1);
    groups = 6;
  }
  if (a.includes(':::')) return false;
  const at = a.indexOf('::');
  if (at < 0) return hexGroups(a, groups, groups);
  const left = a.slice(0, at);
  const right = a.slice(at + 2);
  if (right.includes('::')) return false;
  const count = (t: string) => (t === '' ? 0 : t.split(':').length);
  return hexGroups(left, 0, groups - 1) && hexGroups(right, 0, groups - 1) && count(left) + count(right) <= groups - 1;
}

/** What the proxy field sends when the user applies it: the typed address (or, untouched, the stored one) in normal
    form, "" to remove it; null while it is not an address. Sent even when it equals the stored one. */
export function proxySubmission(typed: string | null, stored: string): string | null {
  return normalizeProxyUrl(typed ?? stored);
}

/** A Services, Identity or swap patch as the fields of ProvisionSettings it changes; fields the page does not show are not named.
    A proxy address is sent in its normal form when it has one (the engine refuses one that has none). */
export function settingsFields(patch: SettingsPatch): Partial<ProvisionSettings> {
  const out: Record<string, unknown> = {};
  for (const [k, f] of SERVICES) if (patch.services?.[k] !== undefined) out[f] = patch.services[k] ? 'true' : 'false';
  if (patch.services?.t3Channel !== undefined) out.t3CodeChannel = patch.services.t3Channel;
  if (patch.services?.t3ProxyUrl !== undefined) out.t3CodeProxyUrl = normalizeProxyUrl(patch.services.t3ProxyUrl) ?? patch.services.t3ProxyUrl;
  if (patch.identity?.gitName !== undefined) out.gitUserName = patch.identity.gitName.trim() || null;
  if (patch.identity?.gitEmail !== undefined) out.gitEmail = patch.identity.gitEmail.trim() || null;
  if (patch.identity?.keepCredentials !== undefined) out.gitCredentialStore = patch.identity.keepCredentials;
  if (patch.swap?.sizeGb !== undefined) out.swapSizeGb = patch.swap.sizeGb;
  if (patch.identity?.historyDays !== undefined) out.historyRetentionDays = historyRetention(patch.identity.historyDays);
  return out as Partial<ProvisionSettings>;
}

/** The chat history a VM's backups keep, as the page shows it: `all` (0 days, kept for good) or a day count; 30 by default. */
export function historyDays(days: number | null | undefined): string {
  if (days === 0) return 'all';
  return typeof days === 'number' && days > 0 ? String(days) : '30';
}

/** The page's choice as the engine stores it: `all` is 0 (never pruned), else the number of days. */
export function historyRetention(choice: string): number {
  if (choice === 'all') return 0;
  const days = Number.parseInt(choice, 10);
  return Number.isFinite(days) && days > 0 ? days : 30;
}

/** The desired state with `fields`, `projects` and `agents` changed and everything else kept as the engine sent it. */
export function withDesired(current: DesiredState | null | undefined, fields: Partial<ProvisionSettings>, projects?: string[], agents?: string[]): DesiredState {
  return {
    ...(current ?? {}), projects: projects ?? [...(current?.projects ?? [])], settings: { ...(current?.settings ?? {}), ...fields },
    ...(agents ? { codingAgents: agents } : {}),
  } as DesiredState;
}

/** The coding agents a desired state names, read as the engine reads them: its list, else the VM's own `AI_TOOLS`
    setting (`none` is no agent), else the default ones. */
export function codingAgents(d: DesiredState | null | undefined): string[] {
  if (d?.codingAgents) return d.codingAgents;
  const saved = (d?.settings?.aiTools ?? '').trim().replace(/^'+|'+$/g, '').trim();
  if (!saved) return DEFAULT_AGENTS;
  const known: string[] = AGENTS.map(a => a.id);
  return [...new Set(saved.split(',').map(t => t.trim()).filter(t => known.includes(t)))];
}

/** Where a host VM's console opens from (`ConsoleOperator`): the user's own primary VM itself, the parent of one of the
    user's child VMs, or, for a VM shared on the host, a running primary VM of the user there. Null: no way from here. */
export function consoleRoute(s: Pick<State, 'vms' | 'hosts'>, hostId: string, vm: string): { vmId: string; child?: string } | null {
  const mine = s.vms.filter(v => v.hostId === hostId);
  const own = mine.find(v => v.name === vm);
  if (own) return { vmId: own.id };
  const parent = mine.find(v => v.children.some(c => c.name === vm));
  if (parent) return { vmId: parent.id, child: vm };
  const hv = s.hosts.find(h => h.id === hostId)?.vms.find(v => v.name === vm);
  const via = hv?.shared && hv.role === 'child' ? mine.find(v => v.power === 'on') : undefined;
  return via ? { vmId: via.id, child: vm } : null;
}

export function toAgents(a: AgentsResponse | null | undefined): Agent[] {
  return (a?.agents ?? []).map(x => ({ id: x.tool, name: x.name || x.tool, version: x.version, latest: x.latest ?? x.version, installed: true, newer: x.updateAvailable, signedIn: x.signedIn ?? null, lostAt: x.lostAt ?? null }));
}

/** One of the user's primaries, with what its engine said about it. `id` is chosen by the caller. */
export function toVm(id: string, engine: string, r: VmResponse, all: VmResponse[], hostVersionText: string, p: VmParts): Vm {
  const applied = p.status?.applied ?? null;
  const ru = r.resourceUsage;
  const updateTo = p.update?.hostUpdate ? p.update.hostUpdate.version : p.update?.newerPayload || p.status?.newerPayload ? hostVersionText : null;
  const idle = r.idlePolicy;
  return {
    id,
    name: r.name,
    hostId: engine,
    power: power(r.state),
    saved: r.state === 'saved',
    powerKnown: r.state !== 'unknown' && r.state !== 'absent',
    address: r.publicHost,
    sshPort: r.sshForwardPort ?? null,
    os: '',
    installed: when(applied?.installedAt ?? r.created),
    reprovisioned: when(applied?.reprovisionedAt),
    version: shortCommit(applied?.commit),
    changeWaits: p.status?.settingsChanged ? 'Settings' : null,
    settings: {
      hw: {
        memGb: p.status?.pendingRamGb ?? r.pendingRamGb ?? r.ramGb, cpus: p.status?.pendingCpu ?? r.pendingCpu ?? r.cpu,
        checkpoints: p.boot?.automaticCheckpoints ?? false, startWithHost: p.boot?.startsWithHost ?? false,
      },
      // The host pins the Ubuntu release (24.04 LTS); it is not chosen per VM.
      disk: { diskGb: p.disk?.desired ?? r.diskGb, ubuntu: '24.04' },
      idle: {
        afterMin: idle.timeoutMinutes,
        then: idle.action === 'off' ? 'never' : idle.action,
        maxMin: idle.maxTimeoutMinutes > 0 ? idle.maxTimeoutMinutes : 0,
        forced: Boolean(idle.forceEnabled || idle.maxTimeoutMinutes > 0),
      },
      services: services(p.desired?.desired?.settings),
      identity: {
        gitName: p.desired?.desired?.settings.gitUserName ?? '', gitEmail: p.desired?.desired?.settings.gitEmail ?? '',
        keepCredentials: p.desired?.desired?.settings.gitCredentialStore ?? false,
        historyDays: historyDays(p.desired?.desired?.settings.historyRetentionDays),
      },
      agents: agentSwitches(codingAgents(p.desired?.desired)),
      swap: { sizeGb: p.desired?.desired?.settings.swapSizeGb ?? 'auto' },
    },
    appliedHw: { memGb: r.ramGb, cpus: r.cpu },
    usage: {
      cpuPct: ru?.cpuUsagePercent ?? null,
      memUsedGb: gb(ru?.memoryDemandBytes ?? ru?.memoryAssignedBytes),
      diskUsedGb: gb(ru?.diskFileBytes),
    },
    memTotalGb: r.ramGb,
    diskTotalGb: r.diskGb,
    diskPath: r.diskPath ?? null,
    agents: toAgents(p.agents),
    children: all.filter(c => c.kind === 'child' && c.parent === r.name).map(c => ({
      name: c.name, os: '', left: c.lease?.expiresAt ? when(c.lease.expiresAt) : '–', power: power(c.state), shared: c.sharing === 'host',
    })),
    projectsOn: [...(p.desired?.desired?.projects ?? [])],
    forwards: [],
    sharing: { vscodeWeb: services(p.desired?.desired?.settings).vscodeWeb, smb: false, mic: false },
    vscodeWebLive: vscodeWebLive(p.vscodeWeb),
    diskSize: p.disk ? { currentGb: p.disk.current, desiredGb: p.disk.desired, minGb: p.disk.minimumGb, maxGb: p.disk.maximumGb, pending: p.disk.pending } : undefined,
    checkpointsSupported: p.boot ? p.boot.checkpointsSupported : undefined,
    backups: (p.backups ?? []).map(toBackup),
    backupSchedule: { everyH: p.backupSettings?.effective.intervalHours ?? 0, keep: p.backupSettings?.effective.keep ?? 0 },
    updateTo,
    problems: p.problems,
  };
}

const TRIGGER: Record<string, Backup['kind']> = { scheduled: 'Scheduled', manual: 'Requested', 'pre-reinstall': 'Before reinstall', slot: 'Slot' };

export function toBackup(b: BackupSummary): Backup {
  return {
    id: b.id,
    at: when(b.createdAt),
    kind: TRIGGER[b.kind === 'slot' ? 'slot' : b.trigger] ?? 'Requested',
    size: bytes(b.sizeBytes),
    files: b.fileCount ?? null,
    pinned: b.pinned,
    protected: b.protected,
  };
}

/** The steps of the provision, reinstall and restore jobs (ProvisionJob.Steps, ReinstallJob.Steps) in the words the UI shows. */
const PROVISION_STEPS: [string, string][] = [
  ['source', 'Source'], ['copy', 'Copying'], ['provision', 'Provisioning'], ['restore', 'Restoring'], ['project-commands', 'Project commands'], ['applied', 'Checking'], ['finish', 'Finishing'],
];
const REINSTALL_STEPS: [string, string][] = [['media', 'Preparing image'], ['backup', 'Backing up'], ['delete', 'Deleting'], ['create', 'Creating'], ...PROVISION_STEPS];
const RESTORE_STEPS: [string, string][] = [['restore', 'Restoring']];
const AGENT_UPDATE_STEPS: [string, string][] = [
  ['claude', 'Updating Claude Code'], ['codex', 'Updating Codex'], ['opencode', 'Updating OpenCode'],
  ['antigravity', 'Updating Antigravity'], ['t3', 'Updating T3 Code'], ['report', 'Checking agents'],
];
const MOVE_STORAGE_STEPS: [string, string][] = [
  ['move', 'Moving disk'], ['finish', 'Updating storage'],
];
const STEPS: Record<string, [string, string][]> = {
  provision: PROVISION_STEPS, reinstall: REINSTALL_STEPS, restore: RESTORE_STEPS, 'update-agents': AGENT_UPDATE_STEPS, 'move-storage': MOVE_STORAGE_STEPS,
};
/** A provision the user asked for starts a VM that is off first (ProvisionStart.Step). It comes before the first step and
    stays out of the list, so the bar of an engine that sends no whole-job percentage is the same as before. */
const START_STEP: [string, string] = ['start', 'Starting the VM'];

const JOB_KINDS: Record<string, JobKind> = {
  provision: 'reprovision', 'create-vm': 'create', reinstall: 'reinstall', restore: 'restore', 'update-agents': 'update', 'move-storage': 'move',
};
/** Engine job kinds the VM pages show. */
export const VM_JOB_KINDS = Object.keys(JOB_KINDS);

/** A job of one of the user's VMs, or null for kinds the VM pages do not show. `as` overrides the kind for a
    job this UI started as an update. */
/** What newer engines add to a job: the whole job's percentage with the current sub-step in a few words, and the
    titles of optional steps that failed in a job that succeeded. Read where present; older engines have neither. */
type JobExtras = { overall?: { percent: number; label: string } | null; warnings?: string[] | null };

export function toJob(key: string, vmId: string, j: JobResponse, as?: JobKind): Job | null {
  const kind = as ?? JOB_KINDS[j.kind];
  if (!kind) return null;
  const x = j as JobResponse & JobExtras;
  const state: Job['state'] = j.state === 'succeeded' ? 'done' : j.state === 'failed' ? 'failed' : j.state === 'cancelled' ? 'stopped' : 'running';
  const withStep = [...j.progress].reverse().find(p => p.step);
  const failed = state === 'failed' ? failedStepOf(j.result) : null;
  let step: string, stepIndex: number, stepCount: number, pct: number;
  const steps = STEPS[j.kind];
  if (steps) {
    const name = failed ?? withStep?.step ?? j.phase ?? steps[0][0];
    const at = Math.max(0, steps.findIndex(s => s[0] === name));
    step = name === START_STEP[0] ? START_STEP[1] : steps[at][1];
    stepIndex = at;
    stepCount = steps.length;
    // A step that counts itself moves the bar within its share.
    const own = withStep && withStep.step === name && withStep.percent != null ? Math.max(0, Math.min(100, withStep.percent)) / 100 : 0;
    pct = Math.round(((at + own) / stepCount) * 100);
  } else {
    step = j.phase ?? j.progress.at(-1)?.text ?? '';
    stepIndex = 0;
    stepCount = 1;
    pct = 0;
  }
  // The engine's own count of the whole job wins over the step's place in the list.
  if (x.overall) {
    pct = x.overall.percent;
    if (x.overall.label && !failed) step = x.overall.label;
  }
  if (state === 'done') pct = 100;
  return {
    id: key, vmId, kind, state, step, stepIndex, stepCount, pct: Math.max(0, Math.min(100, pct)),
    log: j.progress.map(p => p.text),
    error: j.error ?? null,
    repair: null,
    ...(x.warnings?.length ? { warnings: x.warnings } : {}),
  };
}

/** The step a failed job names in its result (`failedStep`), if any. */
function failedStepOf(result: unknown): string | null {
  const r = result as Record<string, unknown> | null;
  return r && typeof r === 'object' && typeof r.failedStep === 'string' ? r.failedStep : null;
}

export function toHostJob(j: JobResponse): HostJob {
  return {
    id: j.id,
    kind: j.kind,
    vm: j.vmName ?? '–',
    owner: j.initiator ?? '–',
    state: j.state === 'failed' || j.state === 'cancelled' ? 'failed' : j.state === 'succeeded' ? 'done' : 'running',
    phase: j.phase ?? j.state,
    created: when(j.created),
    retry: j.state === 'failed' && (j.kind === 'provision' || j.kind === 'reinstall'),
  };
}

export function toHostVm(r: VmResponse): HostVm {
  const ru = r.resourceUsage;
  const mode = r.network?.mode;
  return {
    name: r.name,
    owner: r.owner,
    role: r.kind === 'child' ? 'child' : 'primary',
    parent: r.parent ?? undefined,
    power: power(r.state),
    saved: r.state === 'saved',
    cpuPct: ru?.cpuUsagePercent ?? 0,
    memGb: gb(ru?.memoryAssignedBytes) ?? 0,
    memMaxGb: r.ramGb,
    diskGb: r.diskGb,
    cpus: r.cpu,
    network: mode === 'relayed' || mode === 'direct' ? mode : 'default',
    address: r.observed?.addresses?.[0]?.address ?? r.publicHost,
    lease: r.lease?.expiresAt ? when(r.lease.expiresAt) : 'no expiry',
    // `shared` is the caller's access to someone else's VM; the VM's own setting is its sharing scope.
    shared: r.sharing === 'host',
    tokensToday: String(r.tokenUsage?.today.tokens ?? 0),
    diskPath: r.diskPath ?? null,
  };
}

export function toHostUser(u: UserDetail, tokens: TokenSummary[]): HostUser {
  const a = u.allowance, e = u.effective;
  const lifetime = e.maxChildLifetimeSeconds;
  return {
    name: u.name,
    role: u.role,
    enabled: u.enabled,
    maxVms: u.maxVms,
    hostForwards: u.allowHostForwards ? 'allowed' : 'refused',
    httpsForwards: !!u.allowHttpsForwards,
    nested: u.allowNested === true ? 'on' : u.allowNested === false ? 'off' : 'inherit',
    allowance: {
      childVms: a.allowChildCreation ?? e.allowChildCreation,
      maxChildren: a.maxRetainedChildren ?? e.maxRetainedChildren,
      cpu: a.cpuBudget ?? null,
      ramGb: a.ramBudgetBytes === null || a.ramBudgetBytes === undefined ? null : Math.round(a.ramBudgetBytes / GB),
      diskGb: a.storageBudgetBytes === null || a.storageBudgetBytes === undefined ? null : Math.round(a.storageBudgetBytes / GB),
      maxLifetime: lifetime === null || lifetime === undefined ? '' : `${Math.round(lifetime / 3600)}h`,
      neverLifetime: a.allowNeverLifetime ?? e.allowNeverLifetime,
      sharing: a.allowSharing ?? e.allowSharing,
      maxIdleMin: a.maxIdleTimeoutMinutes ?? null,
      effectiveMaxIdleMin: e.maxIdleTimeoutMinutes ?? null,
    },
    primaries: u.vms.primaries,
    children: u.vms.children,
    tokensMonth: String(u.usageTokensMonth ?? 0),
    tokens: tokens.map(t => ({ id: t.id, label: t.label, created: when(t.created), lastUsed: when(t.lastUsed) })),
  };
}

/** The stored allowance from the edited user; durations as `<n>h` or `<n>d`, empty for the host default. */
export function allowanceOf(u: HostUser): E['schemas']['UserAllowance'] {
  const m = /^(\d+)\s*([hd])$/.exec(u.allowance.maxLifetime.trim());
  return {
    allowChildCreation: u.allowance.childVms,
    maxRetainedChildren: u.allowance.maxChildren,
    cpuBudget: u.allowance.cpu,
    ramBudgetBytes: u.allowance.ramGb === null ? null : u.allowance.ramGb * GB,
    storageBudgetBytes: u.allowance.diskGb === null ? null : u.allowance.diskGb * GB,
    maxChildLifetimeSeconds: m ? +m[1] * (m[2] === 'd' ? 86400 : 3600) : null,
    allowNeverLifetime: u.allowance.neverLifetime,
    allowSharing: u.allowance.sharing,
    maxIdleTimeoutMinutes: u.allowance.maxIdleMin ?? null,
  };
}

export function toMedia(m: MediaItem): Host['media'][number] {
  return {
    id: m.id, name: m.name, owner: m.owner, role: m.role, state: m.state, size: bytes(m.sizeBytes), refs: m.references, created: when(m.created),
    preparable: !!m.windows && !m.windows.prepared && m.role === 'install' && m.state === 'ready',
  };
}

const usageText = (u: UsageSummary) => ({ tokens: Math.round(u.totals.tokens).toLocaleString('en-US'), cost: `$${u.totals.costUsd.toFixed(2)}` });

/** One VM's usage per window; a window whose read failed is null. `raw` keeps the engine's answers for the export. */
export function toVmUsage(read: Partial<Record<'today' | 'month' | 'all', UsageSummary | null>>): VmUsage {
  const w = (k: 'today' | 'month' | 'all') => { const u = read[k]; return u ? usageText(u) : null; };
  return { windows: { today: w('today'), month: w('month'), all: w('all') }, raw: { ...read } };
}

const hours = (s: number | null | undefined) => (s === null || s === undefined ? null : Math.round((s / 3600) * 10) / 10);

/** The override lifetime in seconds to store: the stored seconds while the hours shown for them are unchanged (an edit of
    another override keeps 90 minutes at 90 minutes, not 1.5 h rounded), else the hours entered. */
export function lifetimeSeconds(v: { maxChildLifetimeHours: number | null; maxChildLifetimeSeconds?: number | null }): number | null {
  if (v.maxChildLifetimeHours === null) return null;
  const stored = v.maxChildLifetimeSeconds ?? null;
  return stored !== null && hours(stored) === v.maxChildLifetimeHours ? stored : Math.round(v.maxChildLifetimeHours * 3600);
}

/** The admin controls of one VM from what each route answered; a part whose route failed (or does not apply) is null. */
export function toHostVmAdmin(o: VmOverrides | null, n: VmNetworkView | null, m: MemoryFloorView | null, x: NestedView | null, i: IdlePolicyView | null,
  problems: string[] = []): HostVmAdmin {
  return {
    overrides: o && {
      allowChildCreation: o.stored?.allowChildCreation ?? null, maxRetainedChildren: o.stored?.maxRetainedChildren ?? null,
      maxChildLifetimeHours: hours(o.stored?.maxChildLifetimeSeconds), maxChildLifetimeSeconds: o.stored?.maxChildLifetimeSeconds ?? null, allowNeverLifetime: o.stored?.allowNeverLifetime ?? null, allowSharing: o.stored?.allowSharing ?? null,
      effective: {
        allowChildCreation: o.effective.allowChildCreation, maxRetainedChildren: o.effective.maxRetainedChildren, maxChildLifetimeHours: hours(o.effective.maxChildLifetimeSeconds),
        allowNeverLifetime: o.effective.allowNeverLifetime, allowSharing: o.effective.allowSharing,
      },
    },
    network: n && {
      // The editor holds only the static address the admin set: the one the VM has now (from DHCP, without a prefix)
      // would come back after a clear.
      address: n.desiredAddress ?? '', applied: n.address ?? '', gateway: n.gateway ?? '', dns: [...(n.dns ?? [])], maySetAddress: n.maySetAddress, pending: n.pending, appliesOn: n.appliesOn ?? '',
    },
    memoryFloor: m && { minimumGb: m.minimumRamGb ?? null, effectiveMb: m.effectiveMinimumRamMb ?? null, source: m.source, mayEdit: m.mayEdit },
    nested: x && { desired: x.desired, current: x.current, pending: x.pending, selectable: x.selectable && x.available, appliesOn: x.appliesOn },
    idle: i && {
      timeoutMinutes: i.timeoutMinutes,
      action: i.action === 'save' || i.action === 'shutdown' ? i.action : 'off',
      maxTimeoutMinutes: i.maxTimeoutMinutes,
      forced: Boolean(i.forceEnabled || i.maxTimeoutMinutes > 0),
    },
    problems,
  };
}

export function toUsage(u: UsageSummary, window: Host['usage']['window']): Host['usage'] {
  const n = (x: number) => Math.round(x).toLocaleString('en-US');
  const usd = (x: number) => `$${x.toFixed(2)}`;
  return {
    window,
    byUser: u.byUser.map(x => ({ user: x.user, vms: x.vms, tokens: n(x.tokens), cost: usd(x.costUsd) })),
    byVm: u.byVm.map(x => ({ vm: x.vm, owner: x.user, tokens: n(x.tokens), cost: usd(x.costUsd) })),
  };
}

export function toCert(h: HttpsStatus, now: Date): Host['cert'] {
  const c = h.certificate;
  if (!c) return null;
  return {
    subject: c.subject,
    validUntil: when(c.notAfter).slice(0, 10),
    daysLeft: Math.floor((new Date(c.notAfter).getTime() - now.getTime()) / 86400000),
    sha256: c.sha256,
    issuer: c.issuer,
  };
}

type Loose = Record<string, unknown>;
const str = (v: unknown) => (typeof v === 'string' ? v : v === null || v === undefined ? '' : String(v));

/** `GET /host/config`: one section per key; `source` and `updatedAt` are the engine's, not the section's. */
export function toConfig(cfg: HostConfig): Host['config'] {
  return Object.entries(cfg).filter(([, v]) => v && typeof v === 'object').map(([name, v]) => {
    const { source: _s, updatedAt, ...rest } = v as Loose & { source?: string; updatedAt?: string | null };
    return { name, json: JSON.stringify(rest, null, 2), updated: updatedAt ? when(updatedAt) : 'default' };
  });
}

export function toStatus(st: HostStatus | null): Pick<Host, 'health' | 'capacity'> {
  const h = st?.health, cap = st?.capacity;
  const tb = (n: number) => Math.round((n / 1024 ** 4) * 100) / 100;
  const vols = cap?.volumes ?? [];
  const total = vols.reduce((s, v) => s + v.totalBytes, 0), free = vols.reduce((s, v) => s + v.freeBytes, 0);
  return {
    health: { hypervisor: h?.hypervisor || '–', database: h?.database || '–', media: h?.media || '–', inventory: h?.inventory || '–' },
    capacity: {
      mode: st?.capacityMode === 'enforce' ? 'enforce' : 'observe',
      ram: [gb(cap?.ram.committedBytes ?? 0) ?? 0, gb(cap?.ram.totalBytes ?? 0) ?? 0],
      cpu: [cap?.cpu.active ?? 0, cap?.cpu.logical ?? 0],
      disk: [tb(total - free), tb(total)],
    },
  };
}

const KINDS: Record<string, string> = { hyperv: 'Hyper-V', proxmox: 'Proxmox', external: 'External' };
export const hostKind = (c: HostCapabilities | null | undefined) => (c ? KINDS[c.kind] ?? c.kind : '');

/** The host's install images: the catalog's files, the current one marked. */
export function toIsos(c: IsoCatalog | null | undefined): Host['isos'] {
  return (c?.entries ?? []).map(e => ({ name: e.fileName, current: e.isCurrent, size: bytes(e.sizeBytes) }));
}

/** Host update states (HostUpdateState, camelCase) while an update is under way. */
const UPDATE_RUNNING = new Set(['checking', 'staged', 'draining', 'handedOff', 'applying']);
export const updateRunning = (row: unknown) => !!row && UPDATE_RUNNING.has(str((row as Loose).state));

export function toUpdates(u: HostUpdateStatus): HostUpdate[] {
  return u.history.map(x => {
    const st: string = x.state;
    return {
      at: when(x.started),
      from: '–',
      to: shortCommit(x.commit),
      state: st === 'succeeded' ? 'done' : st.startsWith('rolledBack') ? 'rolled back' : UPDATE_RUNNING.has(st) ? 'running' : 'failed',
      by: '–',
    };
  });
}

export function toWindows(w: HostWindows | null): { winKeys: WinKey[]; winGuests: (WinGuest & { incarnation: string })[] } {
  // A released guest is an earlier incarnation of a VM that was deleted; it holds no key and takes no action.
  const guests = (w?.guests ?? []).filter(g => !g.released);
  const held = new Set(guests.map(g => g.keyId).filter(Boolean));
  const kind = (k: string): WinKey['kind'] => (/mak/i.test(k) ? 'MAK' : /kms/i.test(k) ? 'KMS' : 'Retail');
  return {
    winKeys: (w?.keys ?? []).map(k => ({
      id: k.id, product: k.product, edition: k.edition, kind: kind(k.kind), partial: k.partialKey, used: k.budget ? `${k.used} / ${k.budget}` : String(k.used), held: held.has(k.id),
      budget: k.budget ?? null, notes: k.notes || null,
    })),
    winGuests: guests.map(g => ({
      name: g.vmName,
      stage: g.stage,
      activation: g.activation === 'activated' ? 'activated' : g.activation === 'grace' ? 'grace' : 'not activated',
      keyId: g.keyId || null,
      incarnation: g.incarnation,
    })),
  };
}

export function toDevice(d: DeviceItem): Device {
  return { id: d.id, name: d.name, kind: '–', added: when(d.added).slice(0, 10), seen: '–', me: d.me, revoked: d.revoked };
}

export function toPhoneApprover(hostId: string, hostName: string, d: VaultDeviceItem): PhoneApprover {
  const fmt = (ms: number | null | undefined, dateOnly = false) => {
    if (!ms) return '–';
    const text = when(new Date(ms).toISOString());
    return dateOnly ? text.slice(0, 10) : text;
  };
  return { id: d.id, hostId, hostName, label: d.label, added: fmt(d.createdAt, true), seen: fmt(d.lastUsedAt) };
}

/** `{type, title, status, detail, code}` from the engine, `{title, status, code}` from the agent. */
export function problemText(e: unknown, fallback = 'Failed'): string {
  if (e && typeof e === 'object') {
    const p = e as Loose;
    const code = typeof p.code === 'string' ? p.code : '';
    const detail = typeof p.detail === 'string' ? p.detail : '';
    const genericRefusal = !detail || detail.startsWith('VM operation refused:');
    if (code === 'insufficient-host-memory' && genericRefusal) {
      const needed = typeof p.neededBytes === 'number' && p.neededBytes > 0 ? gb(p.neededBytes) : null;
      const free = typeof p.freeBytes === 'number' && p.freeBytes >= 0 ? gb(p.freeBytes) : null;
      if (needed !== null && free !== null) return `Not enough free memory on the host to start the VM (${needed} GB needed, ${free} GB free).`;
      if (needed !== null) return `Not enough free memory on the host to start the VM (${needed} GB needed).`;
      return 'Not enough free memory on the host to start the VM.';
    }
    if (code === 'capacity-exhausted' && p.resource === 'ram' && genericRefusal) {
      const needed = typeof p.requested === 'number' && p.requested > 0 ? gb(p.requested) : null;
      const available = typeof p.available === 'number' && p.available >= 0 ? gb(p.available) : null;
      if (needed !== null && available !== null) return `Not enough free memory on the host (${needed} GB needed, ${available} GB available).`;
      return 'Not enough free memory on the host.';
    }
    if (code === 'start-failed' && detail === 'VM operation refused: start failed.') {
      return 'The VM could not be started on the host.';
    }
    if (detail) return detail;
    if (typeof p.title === 'string' && p.title) return p.title;
    if (typeof p.message === 'string' && p.message) return p.message;
  }
  return fallback;
}

/** `ABCD-EFGH-...` or `ABCD EFGH ...` → the groups. */
export const codeGroups = (code: string) => code.split(/[\s-]+/).filter(Boolean);

/* --- the repair agent --- */

export type RepairSession = E['schemas']['RepairSessionResponse'];
export type RepairLine = E['schemas']['RepairLineResponse'];
/** Engine job kinds the repair agent works on when they failed. */
const REPAIRABLE = new Set(['provision', 'reinstall', 'restore']);
/** Kinds whose warnings (optional steps that failed) it works on: a restore's have no fix prompt. */
const WARNINGS_REPAIRABLE = new Set(['provision', 'reinstall']);

/** Whether the repair agent can work on a job: one that failed, or one that succeeded with warnings. */
export function repairable(j: JobResponse): boolean {
  if (j.state === 'failed') return REPAIRABLE.has(j.kind);
  return j.state === 'succeeded' && !!(j as JobResponse & JobExtras).warnings?.length && WARNINGS_REPAIRABLE.has(j.kind);
}
const AGENT_NAMES: Record<string, string> = { claude: 'Claude Code', codex: 'Codex', opencode: 'OpenCode', t3: 'T3 Code' };

/** One line of a session as the chat shows it, or null for lines that are not shown (the start, a turn's end, the retry: the outcome says it). */
function repairMessage(l: RepairLine): RepairMessage | null {
  const text = l.text?.trim();
  if (!text) return null;
  switch (l.kind) {
    case 'text': return { from: 'agent', text };
    case 'reply': return { from: 'user', text };
    case 'tool': return { from: 'tool', text };
    case 'note': case 'error': case 'log': case 'end': return { from: 'note', text };
    default: return null;
  }
}

/** A session with the lines read so far. Fixed only when the engine says so: the session ended with `fixed`.
    `sending`: a reply is on its way, so the box waits. */
export function toRepair(s: Omit<RepairSession, 'lines'>, lines: RepairLine[], sending = false): Repair {
  const state: Repair['state'] = s.state === 'working' || (s.state === 'waiting' && sending) ? 'working' : s.state === 'waiting' ? 'asking'
    : s.outcome === 'fixed' ? 'done' : s.outcome === 'stopped' || s.outcome === 'superseded' ? 'stopped' : 'gave-up';
  const outcome = state === 'done' ? (s.retryJobId ? 'Fixed; the job runs again' : s.retryRefused ? `Fixed. ${s.retryRefused}` : 'Fixed')
    : state === 'stopped' ? (s.outcome === 'superseded' ? 'Ended by another job on this VM' : 'Stopped')
    : state === 'gave-up' ? 'Not fixed' : null;
  return {
    agent: (s.agent && AGENT_NAMES[s.agent]) || 'Repair agent',
    state,
    messages: lines.map(repairMessage).filter((m): m is RepairMessage => m !== null),
    t3Thread: s.t3Thread ? { environmentId: s.t3Thread.environmentId ?? null, threadId: s.t3Thread.threadId, title: s.t3Thread.title ?? null } : null,
    outcome,
    at: clock(s.started),
    auto: s.automatic,
  };
}

/** HH:MM of a time, in this device's time zone. */
export function clock(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/* --- upstream config repos --- */

export type UpstreamView = A['schemas']['UpstreamView'];

export const UPSTREAM_SAYS: Record<string, string> = {
  conflict: 'changed here and upstream; an agent resolves it',
  waiting: 'waits for its conflict to be resolved',
  invalid: 'the upstream file is no valid profile',
  refused: 'not taken',
  failed: 'not refreshed',
  'removed-upstream': 'removed upstream; kept here',
};

/** The Projects page's upstream repos: null when no repository is linked. */
export function toUpstream(v: UpstreamView): Upstream | null {
  if (!v.links.length) return null;
  const repos = v.links.map(l => ({
    id: l.id,
    url: l.url,
    ref: l.ref ?? null,
    error: l.error ?? null,
    files: l.files.map(f => ({ profile: f.profile, path: f.path, state: f.state, message: f.message ?? null })),
  }));
  const broken = v.links.find(l => l.error);
  const file = v.links.flatMap(l => l.files).find(f => f.state in UPSTREAM_SAYS);
  const problem = broken ? `${broken.url}: ${broken.error}` : file ? `${file.profile}: ${file.message ?? UPSTREAM_SAYS[file.state]}` : null;
  return { repos, when: v.refreshedAt ? clock(v.refreshedAt) : null, running: v.running, problem };
}

/* --- the one-time upgrade --- */

export type UpgradeView = A['schemas']['UpgradeView'];
const UPGRADE_ORDER: Upgrade['step'][] = ['engine', 'recovery', 'close', 'convert'];

/** The step the dialog is at: the first the agent does not report done or skipped; the recovery step stays while
    its code is on screen. Null: every step is done. */
export function upgradeStep(v: UpgradeView, codeShown: boolean): Upgrade['step'] | null {
  for (const id of UPGRADE_ORDER) {
    if (id === 'recovery' && codeShown) return id;
    const st = v.steps.find(x => x.id === id)?.state;
    if (st !== 'done' && st !== 'skipped') return id;
  }
  return null;
}

export function toUpgradeItem(i: A['schemas']['UpgradeItem']): Upgrade['items'][number] {
  const state = i.state === 'done' || i.state === 'running' || i.state === 'skipped' || i.state === 'failed' ? i.state : 'waiting';
  return { id: i.id, name: i.label, state, count: i.message ?? '', pct: i.percent ?? 0 };
}

/* --- the key vault --- */

/** A request's key in the state: the engine that holds it and its id there. */
export const requestKey = (engine: string, id: string) => `${engine}/${id}`;
export function splitRequestKey(key: string): [string, string] {
  const i = key.indexOf('/');
  return [key.slice(0, i), key.slice(i + 1)];
}

/** Unix milliseconds → `2026-11-13 19:18`. */
const whenMs = (ms: number) => when(new Date(ms).toISOString());

/** Time left until `ms`, in the largest unit: `5 h`, `12 min`. */
export function left(ms: number, now: number): string {
  const s = Math.max(0, Math.round((ms - now) / 1000));
  if (s >= 2 * 86400) return `${Math.round(s / 86400)} d`;
  if (s >= 2 * 3600) return `${Math.round(s / 3600)} h`;
  return `${Math.max(1, Math.round(s / 60))} min`;
}

export function toSecret(v: SecretView): Secret {
  return { name: v.name, note: v.description, hasUsername: v.hasUsername, usedBy: [...new Set(v.leases.map(l => l.vm))], last: whenMs(v.updatedAt), auto: v.autoApprove };
}

/** A lease's key is the engine that holds it and its id there, as the agent's take-back route names it. */
export function toLeases(views: SecretView[], now: number): Lease[] {
  return views.flatMap(v => v.leases.map(l => ({
    id: requestKey(l.engine, l.id), secret: l.name, vmName: `${l.vm} · ${l.engineName}`, reason: '',
    left: l.usesLeft !== null && l.usesLeft !== undefined ? `${l.usesLeft} uses` : left(l.expiresAt, now),
  })));
}

const ACTIONS: Record<string, string> = { added: 'Added', changed: 'Changed', deleted: 'Deleted' };

export function toVaultEvent(h: SecretHistoryItem, devices: Device[]): VaultEvent {
  const p = h.provenance;
  const by = p?.vm ?? (p?.device ? devices.find(d => d.id === p.device)?.name ?? p.device : null) ?? h.actor;
  return { at: when(h.at), vmName: by, secret: h.name, event: ACTIONS[h.action] ?? h.action };
}

/** An approval: the engine's own words (the action) apart from the agent's (the reason). */
export function toApproval(a: ApprovalItem, vmId: string): VaultRequest {
  return {
    id: requestKey(a.engine, a.id), kind: 'lease', secret: a.names.join(', '), vmId, vmName: a.vm, hostName: a.engineName,
    reason: a.reason, span: a.ttlSeconds ? spanText(a.ttlSeconds) : a.uses ? `${a.uses} use${a.uses === 1 ? '' : 's'}` : '', action: a.action, ttlSeconds: a.ttlSeconds ?? null,
    ...(a.displayedElsewhere ? { displayedElsewhere: true } : {}),
  };
}

export function toVaultFile(f: VaultFileItem, vmId: string): VaultFile {
  const type = f.type === 'sqlite' || f.type === 'binary' ? f.type : 'text';
  return { id: requestKey(f.engine, f.id), hostId: f.engine, vmId, vmName: f.vm, hostName: f.engineName, path: f.path, secrets: [...f.names], type, size: Number(f.size) || 0 };
}

/** 7200 → `2 h`, 900 → `15 min`, 86400 → `24 h`. */
export function spanText(s: number): string {
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  // Exact: the label never names a shorter span than the one granted.
  return [h && `${h} h`, m && `${m} min`, sec && `${sec} s`].filter(Boolean).join(' ') || '0 s';
}

/** The spans the approval offers: the VM's own first, then the usual ones. The engine takes 60 s to a day. */
export function spanChoices(own: number | null | undefined): number[] {
  const base = [900, 3600, 8 * 3600, 86400];
  return own ? [own, ...base.filter(x => x !== own)] : base;
}

/* --- this device's links and updates --- */

/** Forwards, the microphone, the share and the SSH alias of one VM, from the agent's connections. */
export function toLink(c: ConnectionView, share: { letter: string | null } | null): Pick<Vm, 'forwards' | 'link'> & { mic: boolean; smb: boolean } {
  const forwards: Forward[] = c.forwards.map(f => ({
    id: f.id, port: f.vmPort ?? f.localPort ?? 0, label: f.label || (f.child ? `${f.child}` : ''), to: f.target === 'lan' ? 'LAN' : 'This device',
    url: f.url ?? (f.localPort ? `127.0.0.1:${f.localPort}` : ''), closable: f.closable, status: f.message || f.status,
  }));
  return { forwards, link: { alias: c.alias, sshConfig: c.sshConfig ?? null, share: share?.letter ?? null }, mic: c.mic.enabled, smb: !!share?.letter };
}

/** The agent wrote the VM's `Host` block, or found it as it should be. */
export const aliasWritten = (status: string | null | undefined) => status === 'added' || status === 'replaced' || status === 'unchanged';

const PART_STATES = new Set(['pending', 'running', 'done', 'skipped', 'failed']);
export function toEverything(v: EverythingView): Everything {
  return {
    running: v.running,
    parts: v.parts.map(p => ({
      part: p.part === 'engine' || p.part === 'vms' ? p.part : 'device',
      name: p.part === 'vms' ? `Your VMs on ${p.name}` : p.name,
      state: (PART_STATES.has(p.state) ? p.state : 'pending') as Everything['parts'][number]['state'],
      detail: p.detail ?? null,
    })),
  };
}

/** A request to enter a secret: the description and the reason are the agent's. */
export function toEntryRequest(r: EntryRequestItem, vmId: string): VaultRequest {
  const words = [r.description, r.reason].filter(x => x && x.trim()).join(' — ');
  return {
    id: requestKey(r.engine, r.id), kind: 'enter', secret: r.name, vmId, vmName: r.vm, hostName: r.engineName, reason: words, span: '',
    ...(r.displayedElsewhere ? { displayedElsewhere: true } : {}),
  };
}

/* --- profiles --- */

const arr = (v: unknown) => (Array.isArray(v) ? v : []);

/** A profile document as the screens show it; `doc` keeps the document itself for the editor. */
const DISPATCH_STATES: readonly ConflictDispatch['state'][] = ['running', 'resolved', 'failed', 'skipped'];

/** A JSON object side of a conflict; anything else (a deletion, a missing side) is null. */
const side = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null);

/** What the agent says about a dispatch, with the host's name for its engine id. */
export function toDispatch(d: ConflictDispatchStatus, hostName: (engine: string) => string): ConflictDispatch {
  const state = DISPATCH_STATES.includes(d.state as ConflictDispatch['state']) ? d.state as ConflictDispatch['state'] : 'failed';
  return { state, vm: d.vm, host: hostName(d.engine), message: d.message ?? null, automatic: d.automatic };
}

/** An open conflict as the engine lists it, with the latest dispatch of it this device started. */
export function toConflict(c: ProfileConflictResponse, dispatch: ConflictDispatch | null): ProfileConflict {
  return { id: c.id, profile: c.profile, fields: c.fields ?? [], base: side(c.base), ours: side(c.ours), theirs: side(c.theirs), merged: side(c.merged), dispatch };
}

export function toProfile(r: ProfileResponse, conflict: boolean): Profile {
  const d = (r.profile ?? {}) as Loose;
  const sdks = d.sdks && typeof d.sdks === 'object' && !Array.isArray(d.sdks) ? d.sdks as Loose : {};
  return {
    name: r.name,
    revision: r.revision,
    conflict,
    doc: d,
    repos: arr(d.repos).map(x => ({ url: str((x as Loose)?.url), directory: str((x as Loose)?.directory) })),
    sdks: Object.fromEntries(Object.entries(sdks).map(([k, v]) => [k, Array.isArray(v) ? v.join(' ') : str(v)])),
    mcp: arr(d.mcp).map(x => {
      const m = (x ?? {}) as Loose;
      return { name: str(m.name), type: str(m.type), command: str(m.command ?? m.url), args: arr(m.args).map(str) };
    }),
    hostPackages: arr(d.hostPackages).map(str),
    provisionCommands: arr(d.provisionCommands).map(str),
    forwards: arr(d.forwards).map(x => ({ port: Number((x as Loose)?.port) || 0, label: str((x as Loose)?.label) })),
  };
}

/**
 * VS Code web as the VM answered: after a switch, whether it took it; after a read, whether the unit is where the stored
 * choice wants it (a read that reached nothing claims nothing). The port is the one the guest configured.
 */
function vscodeWebLive(w: VmVsCodeWeb | null | undefined): Vm['vscodeWebLive'] {
  if (!w) return null;
  if (w.applied != null) return { applied: w.applied, problem: w.problem ?? null, port: w.port };
  if (w.active == null || w.installed == null) return w.problem ? { applied: false, problem: w.problem, port: w.port } : null;
  const applied = w.active === w.wanted;
  return { applied, problem: applied ? null : w.wanted && !w.installed ? 'not-installed' : 'apply-failed', port: w.port };
}
