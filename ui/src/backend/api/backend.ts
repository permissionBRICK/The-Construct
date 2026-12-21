import createClient, { type Client } from 'openapi-fetch';
import type { paths as AgentPaths } from '../generated/agent';
import type { paths as EnginePaths } from '../generated/engine';
import type {
  AddHostRequest, AgentId, Backend, CreateVmRequest, Feature, FileAction, FirstRunRequest, Host, HostProbe, HostUser, HostVm, HostVmAdmin, HostVmAdminPatch, Job, JobKind, Open, PhoneApprover, PhonePairingResult, Prefs, ProfileConflict, ProfileSave, RevealedSecret, SecretUpdate, SettingsPatch, SignIn, SignInInput, State, Upgrade,
  T3Thread, UpstreamImportResult, UpstreamRepoFiles, VaultMode, Microphone, ReinstallBackup, PendingScrub, UpstreamPushResult, VaultRequest, Vm, VmUsage, WinKey,
} from '../types';
import { followEvents, type AgentEventData } from './events';
import { browserCanDownload, downloadFile, openExternal } from '../../ui/shell';
import { agentList, agentSwitches, DEFAULT_AGENTS } from '../../model/settings';
import { buildPhonePairingUrl } from '../../model/qr';
import {
  updateRunning, allowanceOf, codeGroups, hostVersion, jobKey, problemText, splitJobKey, toCert, toConfig, toDevice, toHostJob, toHostUser, toHostVm, toJob,
  toMedia, toPhoneApprover, toStatus, toUpdates, toUsage, toVm, toWindows, vmKey, toSecret, toLeases, toVaultEvent, toApproval, toEntryRequest, toVaultFile, toProfile, toConflict, toDispatch, splitRequestKey, requestKey, VM_JOB_KINDS,
  settingsFields, withDesired, codingAgents, toLink, toEverything, hostKind, toIsos, toRepair, repairable, upgradeStep, toUpgradeItem, toUpstream,
  toVmUsage, toHostVmAdmin, lifetimeSeconds, normalizeProxyUrl, PROXY_URL_ERROR, consoleRoute, type DesiredResponse,
  type RepairSession, type UpstreamView, type RepairLine, type UpgradeView, type AgentSignIn,
  type DeviceItem, type ProfileResponse, type ProfileConflictResponse, type ConflictDispatchStatus, type AuditEntry, type EngineView, type Health, type HostUpdateStatus, type HttpsStatus, type JobResponse, type MediaItem, type TokenSummary,
  type UsageSummary, type UserDetail, type VmParts, type VmResponse, type WhoAmI, type HostStatus, type HostConfig, type HostWindows, type HostCapabilities, type IsoCatalog,
  type ConnectionView, type ProvisionSettings, when,
} from './map';

/* The real backend: the device agent's local API and, through its proxy, every engine the user works with.
   The state is assembled from one slice per engine plus this device's own parts; an engine or a route that
   fails leaves its slice as it was, with the error on that host or VM, and never blanks the rest. */

type AgentClient = Client<AgentPaths>;
type EngineClient = Client<EnginePaths>;
type Loose = Record<string, unknown>;

/** What this backend cannot serve yet; the screens show these parts as not available. */
/* `vm-password`: never a GUI action: the old installer took the agent user's password only at install (its terminal prompt
   or -AgentPassword; runs started from the panel always used the default), and a VM is reached by key. `code-reveal`: the
   recovery code is never kept, so it cannot be shown again (Settings issues a new one instead). `windows-sign-in`: wired;
   WINDOWS_GAPS drops it on Windows, the only platform that has it. */
export const API_GAPS: Feature[] = ['vm-password', 'windows-sign-in', 'code-reveal'];
/** On Windows the agent signs in with the Windows user where an engine offers it. */
const WINDOWS_GAPS = API_GAPS.filter(f => f !== 'windows-sign-in');

const NA = 'Not available yet';
const RESTART_LINE = 'Windows has to restart to turn on Hyper-V.';
const PREFS_KEY = 'construct.prefs';
const AUTO_UPDATE_TIP_KEY = 'tip:auto-update';
const AUTO_UPDATE_TIP_STORE = 'construct.autoUpdateTipDismissed';

interface Started { kind: JobKind; from?: string; to?: string; freshImage?: boolean; backupId?: string; agents?: string[] }

/** A coding agent's sign-in this device follows (see ApiBackend.signIn). */
interface SignInAt {
  engine: string; vm: string; vmId: string; agent: AgentId; id: string | null; revision: number;
  /** Started as a browser sign-in (Codex's differs from its device code). */
  browser: boolean;
  forward: 'none' | 'asked' | 'open' | 'failed';
  /** The sign-in session whose redirect the device forwards. */
  forwarded?: string;
}

interface AdminData {
  users: HostUser[];
  status: HostStatus | null;
  updates: HostUpdateStatus | null;
  media: MediaItem[];
  audit: AuditEntry[];
  usage: Host['usage'];
  config: Host['config'];
  https: HttpsStatus | null;
  windows: ReturnType<typeof toWindows>;
  isos: Host['isos'];
  /** A solo host's LAN switch; undefined on any other host. */
  lan: boolean | undefined;
  /** `repair.auto` and `repair.chat` from the host configuration. */
  repairAuto: boolean | undefined;
  repairChat: boolean | undefined;
  /** `storage.vmStorageRoot` from the host configuration; null = Hyper-V default. */
  vmStorageRoot: string | null | undefined;
}

/** A repair session with the lines read so far. */
interface RepairRead { sess: Omit<RepairSession, 'lines'>; lines: RepairLine[]; last: number }

interface Slice {
  view: EngineView;
  me: WhoAmI | null;
  health: Health | null;
  all: VmResponse[];
  mine: VmResponse[];
  parts: Map<string, VmParts>;
  jobs: JobResponse[];
  /** Jobs this page saw end, by id. */
  ended: Map<string, JobResponse>;
  /** Jobs the agent reported lost: no later read of them is shown. */
  lost: Set<string>;
  admin: AdminData | null;
  autoReprovision: boolean | null;
  usageWindow: Host['usage']['window'];
  kind: string;
  storageMoveSupported: boolean;
  problem: string | null;
  /** True once this engine's initial VM list read has answered (or failed), so empty-VM states do not flash early. */
  vmsLoaded: boolean;
  /** The latest repair session of each of the user's VMs, keyed by the VM's name in lower case. */
  repairs: Map<string, RepairRead>;
  /** Failed jobs whose VM was asked for its repair session once. */
  repairChecked: Set<string>;
  /** Failed jobs a start of the repair agent is on its way for; sessions a reply is on its way to. */
  repairStarting: Set<string>;
  replying: Set<string>;
}

const newSlice = (view: EngineView): Slice => ({
  view, me: null, health: null, all: [], mine: [], parts: new Map(), jobs: [], ended: new Map(), lost: new Set(), admin: null, autoReprovision: null,
  usageWindow: 'month', kind: '', storageMoveSupported: false, problem: null, vmsLoaded: false, repairs: new Map(), repairChecked: new Set(), repairStarting: new Set(), replying: new Set(),
});

class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly code: string | null, readonly body: Loose | null = null) { super(message); }
}

/** The data of an openapi-fetch call, or an ApiError with the problem's text. */
async function ok<T>(p: Promise<{ data?: T; error?: unknown; response: Response }>): Promise<T> {
  const r = await p;
  if (!r.response.ok) {
    const e = r.error as Loose | undefined;
    throw new ApiError(problemText(e, `${r.response.status} ${r.response.statusText}`.trim()), r.response.status, typeof e?.code === 'string' ? e.code : null, e ?? null);
  }
  return r.data as T;
}
const errText = (e: unknown) => (e instanceof Error ? e.message : problemText(e));

const store = {
  get<T>(k: string, d: T): T { try { const v = localStorage.getItem(k); return v ? (JSON.parse(v) as T) : d; } catch { return d; } },
  set(k: string, v: unknown) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage off */ } },
};

const ended = (j: JobResponse) => j.state === 'succeeded' || j.state === 'failed' || j.state === 'cancelled';

/** The engine's job list, but a job this page saw end stays ended and listed (a list read before the end may
    arrive after the event). */
function mergeJobs(seen: Map<string, JobResponse>, read: JobResponse[]): JobResponse[] {
  const out = read.map(j => (!ended(j) && seen.has(j.id) ? seen.get(j.id)! : j));
  for (const [id, j] of seen) if (!out.some(x => x.id === id)) out.push(j);
  return out;
}

const LOOPBACK = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\/?$/i;

export interface ApiOptions {
  /** The agent's origin, e.g. `http://127.0.0.1:5123`. */
  base: string;
  /** The agent's token from the URL fragment; sent only as a header. */
  token: string;
  fetch?: typeof fetch;
  /** Milliseconds between reads of what the event stream does not announce (usage, guest reports, host
      administration, profiles, secrets); 0 turns polling off (tests). Default one minute. */
  pollMs?: number;
  /** Milliseconds between reads of the vault requests while one is on screen: a host of the old release sends no
      event when a request is answered elsewhere (on the phone). Default five seconds; 0, or a `pollMs` of 0 without
      this, turns it off. */
  requestPollMs?: number;
  /** false: do not follow `/api/events` (tests drive `onEvent`). */
  events?: boolean;
}

export class ApiBackend implements Backend {
  private s: State;
  private subs = new Set<() => void>();
  private agent: AgentClient;
  private clients = new Map<string, EngineClient>();
  private slices = new Map<string, Slice>();
  private seq = 1;
  /** Notices put away on this device, as the agent keeps them for every surface (finding 45). */
  private dismissed = new Set<string>();
  private dismissedLoaded = false;
  private deviceLoaded = false;
  /** Job starts this page asked for that the engine has not answered yet, by VM: shown as working at once (finding 15). */
  private starting = new Map<string, JobKind>();
  /** Jobs this UI started, with the kind it shows them as, the version an update goes from and to, and how a reinstall was asked for. */
  private started = new Map<string, Started>();
  /** The highest percentage each job showed: its bar never goes back (finding 32). */
  private jobPct = new Map<string, number>();
  private transit = new Map<string, { power: Vm['power']; until: number }>();
  private approving: { id: string; publicKey: string; name: string } | null = null;
  private refreshing = new Map<string, Promise<void>>();
  private again = new Set<string>();
  private stopEvents: (() => void) | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private fetchImpl: typeof fetch;
  /** The engine that holds the store: profiles are read and written there. */
  private storeEngine: string | null = null;
  /** The open profile conflicts as the store's engine last listed them, and the agents this device started on them. */
  private openConflicts: ProfileConflictResponse[] = [];
  private dispatches: ConflictDispatchStatus[] = [];
  private deviceItems: DeviceItem[] = [];
  private registered = false;
  /** Vault requests answered here; a read that was under way does not bring them back. */
  private answeredKeys = new Set<string>();
  /** This device's links to the user's VMs, keyed `engine/vm`, with the share where the device maps one. */
  private links = new Map<string, { c: ConnectionView; share: { letter: string | null } | null }>();
  private linkProblem: string | null = null;
  private deviceAutoUpdate = false;
  private desiredSaves = new Map<string, Promise<unknown>>();
  private repairReads = new Map<string, Promise<void>>();
  /** This device runs Windows: Windows sign-in is offered and sent. */
  private windows = false;
  /** This device can run an engine (Windows): the first run offers "This PC". */
  private engineHost = false;
  /** The user chose to restart later; the restart line stays away until the engine step runs again. */
  private restartLater = false;
  /** Wakes the wait for this PC's engine setup when its event arrives. */
  private setupWake: (() => void) | null = null;
  /* The one-time upgrade: the agent's last answer, the recovery code while it is on screen (nowhere else), a step
     this page runs, its error, and the converter's items as its events report them. */
  private upgradeView: UpgradeView | null = null;
  private upgradeCode: string[] | null = null;
  private upgradeBusy = false;
  private upgradeProblem: string | null = null;
  private upgradeItems: Map<string, Upgrade['items'][number]> | null = null;
  /** A new recovery code is being asked for (a reload before the user confirmed the last one); one at a time. */
  private issuing = false;
  /** A code reissue held back while this page was hidden (see deferWhileHidden); run once it shows. */
  private hiddenReissue: (() => void) | null = null;
  /** Removes the visibilitychange listener that runs hiddenReissue; dispose() calls it too. */
  private stopHiddenReissue: (() => void) | null = null;
  /** The issue of the code on screen; the confirm names it, so a code replaced since is never confirmed. */
  private codeIssue = 0;
  private writersTimer: ReturnType<typeof setTimeout> | null = null;
  private requestsTimer: ReturnType<typeof setTimeout> | null = null;
  private stopFocusRefresh: (() => void) | null = null;
  private loaded = false;
  private disposed = false;
  constructor(private opts: ApiOptions) {
    this.fetchImpl = opts.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
    const headers = { Authorization: `Bearer ${opts.token}` };
    this.agent = createClient<AgentPaths>({ baseUrl: opts.base, headers, fetch: this.fetchImpl });
    const p = store.get<Partial<Prefs>>(PREFS_KEY, {});
    this.s = {
      device: { name: '' }, version: '', release: null, vms: [], hosts: [], projects: [], sync: { when: '–', remote: '', rev: '' }, jobs: [],
      vaultRequests: [], vaultFiles: [], secrets: [], leases: [], devices: [], phoneApprovers: [], history: [], vaultModes: [], problems: {}, pairing: null, revocation: null, handout: null,
      prefs: { channel: 'stable', theme: p.theme ?? 'auto', scheme: p.scheme ?? 'green', autoUpdate: false, startWithOs: false, notifications: false },
      upgrade: null, movedNotes: [], notice: null, na: API_GAPS, firstRun: null, everything: null, signIn: null, upstream: null, loading: true,
    };
  }

  /** Loads everything and starts following the agent's events. */
  async start(): Promise<void> {
    if (this.opts.events !== false) {
      this.stopEvents = followEvents({
        url: since => `${this.opts.base}/api/events?since=${since}`,
        headers: { Authorization: `Bearer ${this.opts.token}` },
        fetch: this.fetchImpl,
        on: (type, ev) => this.onEvent(type, ev),
        onDenied: () => this.note('This page lost its connection to Construct; open it again from the tray'),
      });
    }
    if (typeof document !== 'undefined' && typeof window !== 'undefined') {
      const onVisible = () => {
        if (document.visibilityState === 'visible') this.refreshOnShow();
      };
      const onFocus = () => this.refreshOnShow();
      document.addEventListener('visibilitychange', onVisible);
      window.addEventListener('focus', onFocus);
      this.stopFocusRefresh = () => {
        document.removeEventListener('visibilitychange', onVisible);
        window.removeEventListener('focus', onFocus);
      };
    }
    await this.load();
    this.schedule();
  }

  /** Called when the surface becomes visible or focused again (tray re-open, wake from sleep): retries a failed initial
      load, re-checks any engine that failed or has not loaded VMs yet, and refreshes pending vault requests. */
  refreshOnShow() {
    if (this.disposed) return;
    if (!this.loaded) { void this.load(); return; }
    if (!this.registered) return;
    if (this.s.vaultRequests.length) void this.loadRequests();
    const empty = this.s.vms.length === 0;
    for (const [id, sl] of this.slices) {
      if (sl.problem !== null || !sl.vmsLoaded || empty) void this.refreshEngine(id);
    }
  }

  dispose() {
    this.stopEvents?.();
    this.stopFocusRefresh?.();
    this.stopFocusRefresh = null;
    this.stopHiddenReissue?.();
    if (this.timer) clearTimeout(this.timer);
    if (this.writersTimer) clearTimeout(this.writersTimer);
    if (this.requestsTimer) clearTimeout(this.requestsTimer);
    this.requestsTimer = null;
    this.disposed = true;
    this.subs.clear();
  }

  /* --- plumbing --- */

  snapshot(): State { return this.s; }
  subscribe(fn: () => void) { this.subs.add(fn); return () => { this.subs.delete(fn); }; }

  private emit(patch: Partial<State>) {
    this.s = { ...this.s, ...patch };
    for (const f of this.subs) f();
  }

  private note(text: string) { this.emit({ notice: { id: this.seq++, text } }); }

  private engine(id: string): EngineClient {
    let c = this.clients.get(id);
    if (!c) {
      c = createClient<EnginePaths>({ baseUrl: `${this.opts.base}/api/engines/${encodeURIComponent(id)}`, headers: { Authorization: `Bearer ${this.opts.token}` }, fetch: this.fetchImpl });
      this.clients.set(id, c);
    }
    return c;
  }

  /** The slow poll: jobs, VMs, backups and updates arrive as events; this reads what has none. */
  private schedule() {
    const ms = this.opts.pollMs ?? 60000;
    if (!ms) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => { void this.refreshAll().finally(() => this.schedule()); }, ms);
  }

  /** Runs an action; its error becomes the notice. */
  private async run(what: () => Promise<unknown>, done?: string, after?: string): Promise<boolean> {
    try {
      await what();
      if (done) this.note(done);
      return true;
    } catch (e) {
      this.note(errText(e));
      return false;
    } finally {
      if (after) void this.refreshEngine(after);
    }
  }

  private vmRef(vmId: string): { engine: string; name: string; vm: Vm } | null {
    const vm = this.s.vms.find(v => v.id === vmId);
    return vm ? { engine: vm.hostId, name: vm.name, vm } : null;
  }

  /* --- loading --- */

  /** True while the first read from the agent or its engines has neither produced a VM nor finished checking them. */
  private isLoading(): boolean {
    if (!this.loaded) return true;
    if (!this.registered || this.s.upgrade || this.s.firstRun) return false;
    if (this.slices.size === 0) return false;
    for (const sl of this.slices.values()) if (sl.mine.length > 0) return false;
    for (const sl of this.slices.values()) if (!sl.vmsLoaded) return true;
    return false;
  }

  private async load() {
    try {
      const [health, st] = await Promise.all([ok(this.agent.GET('/api/health')), ok(this.agent.GET('/api/state'))]);
      this.emit({ version: health.version.split('+')[0], device: { name: st.device.name ?? '' } });
      this.registered = st.device.registered;
      this.storeEngine = st.device.storeEngine;
      // An old install not converted yet: the upgrade dialog is the only screen until its last step.
      if (await this.loadUpgrade()) { this.loaded = true; this.emit({ loading: false }); return; }
      // Set up, but the code was never confirmed as kept (a reload while it was on screen): shown again, newly issued.
      if (st.device.registered && st.device.recoveryUnconfirmed) {
        this.loaded = true;
        const fr = this.s.firstRun;
        if (!(fr && (fr.busy || (fr.step === 'code' && fr.code)))) await this.reissueFirstRunCode(st.device.account ?? null);
        this.emit({ loading: false });
        return;
      }
      if (!st.device.registered) {
        this.loaded = true;
        await this.loadPlatform();
        if (!this.s.firstRun) {
          let local: string | null = null, known: string | null = null;
          try {
            const r = await this.agent.GET('/api/engines/local');
            local = r.response.status === 200 && r.data ? r.data.url : null;
            known = r.response.status === 200 && r.data ? r.data.known ?? null : null;
          } catch { /* no engine on this machine */ }
          // This PC: where it can host an engine and none runs here, or the one this agent set up runs. Another
          // engine already running here keeps today's fields.
          // `known` only where the agent can sign in there (a cancelled pairing leaves an entry without a sign-in).
          const held = known ? st.engines.find(e => e.id === known) : undefined;
          const thisPc = !this.engineHost ? null : !local ? 'setup' as const : held && (held.signedIn || held.enrolled) ? 'known' as const : null;
          let restart: string | null = null;
          if (thisPc === 'setup') {
            try {
              const v = await ok(this.agent.GET('/api/engines/local/setup'));
              if (v.state === 'restart' && !this.restartLater) restart = v.message ?? RESTART_LINE;
            } catch { /* offered as not started */ }
          }
          this.emit({ firstRun: { step: st.pairing && st.pairing.state === 'waiting' ? 'pairing' : 'start', localAddress: local, thisPc, restart, busy: false, problem: null, code: null,
            pairing: st.pairing && st.pairing.state === 'waiting' ? { code: st.pairing.pairingId, words: st.pairing.words, expiresAt: st.pairing.expiresAt } : null }, loading: false });
        } else {
          this.emit({ loading: false });
        }
        return;
      }
      this.loaded = true;
      // The agent reports the new identity before setup answers with the code: the first run stays while a
      // step runs and while the code is on screen.
      if (this.s.firstRun && !this.s.firstRun.busy && this.s.firstRun.step !== 'code') this.emit({ firstRun: null });
      for (const id of [...this.slices.keys()]) if (!st.engines.some(e => e.id === id)) this.slices.delete(id);
      for (const e of st.engines) {
        const sl = this.slices.get(e.id);
        if (sl) sl.view = e;
        else this.slices.set(e.id, newSlice(e));
      }
      this.compose();
      await Promise.all([this.loadDevices(), this.loadDismissed(), ...st.engines.map(e => this.refreshEngine(e.id)), this.loadVault(), this.loadProfiles(), this.loadUpstream(), this.loadDispatches(),
        // The share is read only where this device can map one: its features first.
        this.loadDevice().then(() => this.loadConnections())]);
      // After the VMs, so a request names the VM the screens know.
      await this.loadRequests();
    } catch (e) {
      this.emit({ loading: false });
      this.note(errText(e));
    }
  }

  /** The notices put away on this device; the agent keeps them, so the pop-out and the window hide the same ones.
      Added to what this page put away: a dismissal still on its way to the agent stays away. */
  private async loadDismissed() {
    try {
      for (const key of await ok(this.agent.GET('/api/notices/dismissed'))) this.dismissed.add(key);
      this.dismissedLoaded = true;
      this.compose();
    } catch { /* the notices stay as they were */ }
  }

  private async loadDevices() {
    try {
      const list = await ok(this.agent.GET('/api/devices'));
      this.deviceItems = list;
      this.emit({ devices: list.map(toDevice) });
    } catch { /* the devices table keeps what it had */ }
  }

  private async refreshAll() {
    if (!this.loaded) { await this.load(); return; }
    // Vault requests arrive as events; the slow read catches an engine that was not reachable when one was filed.
    await Promise.all([this.loadDevices(), ...[...this.slices.keys()].map(id => this.refreshEngine(id)), this.loadVault(), this.loadProfiles(), this.loadUpstream(), this.loadDispatches(), this.loadRequests(), this.loadConnections()]);
  }

  /** This device: its version on offer, channel, automatic updates, start with the OS, its SSH key, what it can do. */
  private async loadDevice() {
    const [upd, set, feat, key, every] = await Promise.allSettled([
      ok(this.agent.GET('/api/update')), ok(this.agent.GET('/api/device/settings')), ok(this.agent.GET('/api/device/features')),
      ok(this.agent.GET('/api/device/ssh-key')), ok(this.agent.GET('/api/update/everything')),
    ]);
    const device = { ...this.s.device };
    const prefs = { ...this.s.prefs };
    let release = this.s.release;
    if (upd.status === 'fulfilled') release = upd.value.available ?? null;
    if (set.status === 'fulfilled') {
      prefs.channel = set.value.channel as Prefs['channel'];
      prefs.startWithOs = !!set.value.startWithOs;
      prefs.notifications = set.value.notifications;
      prefs.micDevice = set.value.micDevice ?? null;
      this.deviceAutoUpdate = set.value.autoUpdate;
      this.deviceLoaded = true;
    }
    if (feat.status === 'fulfilled') {
      device.can = { mic: feat.value.microphone, share: feat.value.share, startWithOs: feat.value.startWithOs };
      this.setPlatform(feat.value.platform);
    }
    if (key.status === 'fulfilled') device.sshKey = key.value.publicKey;
    const everything = every.status === 'fulfilled' && every.value.parts.length ? toEverything(every.value) : this.s.everything ?? null;
    this.emit({ device, prefs, release, everything });
    this.compose();
  }

  /** What this device is, before it has an identity (first run): only Windows offers Windows sign-in. */
  private async loadPlatform() {
    try {
      const f = await ok(this.agent.GET('/api/device/features'));
      this.setPlatform(f.platform);
      this.engineHost = !!f.engineHost;
    } catch { /* offered as not Windows */ }
  }

  private setPlatform(platform: string) {
    this.windows = platform === 'windows';
    this.emit({ na: this.windows ? WINDOWS_GAPS : API_GAPS });
  }

  /** This device's links to the user's VMs: forwards, the microphone, the SSH alias, and the share where it maps one. */
  private async loadConnections() {
    if (!this.registered) return;
    try {
      const list = await ok(this.agent.GET('/api/connections'));
      const canShare = this.s.device.can?.share ?? false;
      const next = new Map<string, { c: ConnectionView; share: { letter: string | null } | null }>();
      await Promise.all(list.map(async c => {
        let share: { letter: string | null } | null = null;
        if (canShare) {
          try { share = await ok(this.agent.GET('/api/connections/{engine}/{vm}/share', { params: { path: { engine: c.engine, vm: c.vm } } })); } catch { share = null; }
        }
        next.set(vmKey(c.engine, c.vm.toLowerCase()), { c, share });
      }));
      this.links = next;
      this.linkProblem = null;
    } catch (e) {
      this.linkProblem = errText(e);
    }
    this.compose();
  }

  private problem(key: keyof State['problems'], text: string | null) {
    const problems = { ...this.s.problems };
    if (text) problems[key] = text; else delete problems[key];
    this.emit({ problems });
  }

  /** Secrets, their leases and history, and each host's vault mode. Values never come here. */
  private async loadVault() {
    if (!this.registered) return;
    const [secrets, history] = await Promise.allSettled([ok(this.agent.GET('/api/vault/secrets')), ok(this.agent.GET('/api/vault/history'))]);
    if (secrets.status === 'fulfilled') {
      this.emit({ secrets: secrets.value.map(toSecret), leases: toLeases(secrets.value, Date.now()) });
      this.problem('secrets', null);
    } else this.problem('secrets', errText(secrets.reason));
    if (history.status === 'fulfilled') {
      this.emit({ history: history.value.map(h => toVaultEvent(h, this.s.devices)) });
      this.problem('history', null);
    } else this.problem('history', errText(history.reason));
    const modes = await Promise.all([...this.slices.values()].map(async sl => {
      try {
        const m = await ok(this.agent.GET('/api/vault/engines/{engine}/mode', { params: { path: { engine: sl.view.id } } }));
        return { hostId: sl.view.id, hostName: sl.view.name, mode: m.mode === 'available' || m.mode === 'locked' ? m.mode : null } as VaultMode;
      } catch (e) {
        return { hostId: sl.view.id, hostName: sl.view.name, mode: null, problem: errText(e) } as VaultMode;
      }
    }));
    this.emit({ vaultModes: modes });
    await Promise.all([this.loadPhoneApprovers(), this.loadScrubs()]);
  }

  /** Secrets the user's VMs still have to scrub, from every host that answers (names only); a host that does not keeps its last list. */
  private async loadScrubs() {
    const lists = await Promise.all([...this.slices.values()].map(async sl => {
      try {
        const r = await ok(this.engine(sl.view.id).GET('/api/v1/vault/scrubs'));
        return r.vms.map(v => ({ hostId: sl.view.id, vm: v.vm, count: v.count, names: [...v.names], since: when(new Date(v.since).toISOString()), delivered: v.delivered }) satisfies PendingScrub);
      } catch {
        return (this.s.scrubs ?? []).filter(x => x.hostId === sl.view.id);
      }
    }));
    this.emit({ scrubs: lists.flat() });
  }

  forgetScrubs(hostId: string, vm: string) {
    if (!(this.s.scrubs ?? []).some(x => x.hostId === hostId && x.vm === vm)) return;
    void this.run(() => ok(this.engine(hostId).DELETE('/api/v1/vault/scrubs/{vm}', { params: { path: { vm } } })), 'Forgotten', hostId)
      .then(() => this.loadScrubs());
  }

  /** Paired phone approvers on every reachable host (`GET /api/v1/vault/devices`); an unreachable host keeps its last list. */
  private async loadPhoneApprovers() {
    if (!this.registered) return;
    const previous = new Map<string, PhoneApprover[]>();
    for (const p of this.s.phoneApprovers) {
      const list = previous.get(p.hostId);
      if (list) list.push(p); else previous.set(p.hostId, [p]);
    }
    const perHost = await Promise.all([...this.slices.values()].map(async sl => {
      try {
        const r = await ok(this.engine(sl.view.id).GET('/api/v1/vault/devices'));
        return r.devices.map(d => toPhoneApprover(sl.view.id, sl.view.name, d));
      } catch {
        return previous.get(sl.view.id) ?? [];
      }
    }));
    this.emit({ phoneApprovers: perHost.flat() });
  }

  /** The VM id the state uses for a VM an engine names. */
  private vmIdOf(engine: string, name: string): string {
    return this.s.vms.find(v => v.hostId === engine && v.name.toLowerCase() === name.toLowerCase())?.id ?? '';
  }

  /** The pending approvals, entry requests and files that still hold a secret, of every engine; an engine that does not
      answer keeps its own. */
  private async loadRequests() {
    if (!this.registered) return;
    const [approvals, entries, files] = await Promise.allSettled([ok(this.agent.GET('/api/vault/approvals')), ok(this.agent.GET('/api/vault/entry-requests')),
      ok(this.agent.GET('/api/vault/files'))]);
    const unreachable = new Set<string>();
    const fresh: VaultRequest[] = [];
    const failed: string[] = [];
    if (approvals.status === 'fulfilled') {
      approvals.value.unreachable.forEach(e => unreachable.add(e));
      fresh.push(...approvals.value.approvals.map(a => toApproval(a, this.vmIdOf(a.engine, a.vm))));
    } else failed.push(errText(approvals.reason));
    if (entries.status === 'fulfilled') {
      entries.value.unreachable.forEach(e => unreachable.add(e));
      fresh.push(...entries.value.requests.map(r => toEntryRequest(r, this.vmIdOf(r.engine, r.vm))));
    } else failed.push(errText(entries.reason));
    // A route that failed, or an engine that did not answer, keeps the requests it had.
    const keep = this.s.vaultRequests.filter(r => {
      const [engine] = splitRequestKey(r.id);
      return unreachable.has(engine) || (r.kind === 'lease' ? approvals.status === 'rejected' : entries.status === 'rejected');
    });
    const ids = new Set(fresh.map(r => r.id));
    let vaultFiles = this.s.vaultFiles;
    if (files.status === 'fulfilled') {
      files.value.unreachable.forEach(e => unreachable.add(e));
      const found = files.value.files.map(f => toVaultFile(f, this.vmIdOf(f.engine, f.vm)));
      const seen = new Set(found.map(f => f.id));
      vaultFiles = [...vaultFiles.filter(f => unreachable.has(f.hostId) && !seen.has(f.id)), ...found];
    } else failed.push(errText(files.reason));
    this.emit({
      vaultRequests: [...keep.filter(r => !ids.has(r.id) && !this.answeredKeys.has(r.id)), ...fresh.filter(r => !this.answeredKeys.has(r.id))],
      vaultFiles: vaultFiles.filter(f => !this.answeredKeys.has(f.id)),
    });
    const names = [...unreachable].map(id => this.slices.get(id)?.view.name ?? id);
    this.problem('requests', failed[0] ?? (names.length ? `Not reachable: ${names.join(', ')}` : null));
    this.watchRequests();
  }

  /** While a request is on screen it is read again every few seconds, so one answered elsewhere leaves soon also
      where its host sends no event (a host of the old release). */
  private watchRequests() {
    const ms = this.opts.requestPollMs ?? (this.opts.pollMs === 0 ? 0 : 5000);
    if (!ms || this.disposed || this.requestsTimer || !this.s.vaultRequests.length) return;
    this.requestsTimer = setTimeout(() => {
      this.requestsTimer = null;
      void this.loadRequests();
    }, ms);
  }

  /** The engine profiles are read from and written to: the store's, else the first one. */
  private profileEngine(): string | null {
    if (this.storeEngine && this.slices.has(this.storeEngine)) return this.storeEngine;
    return this.slices.keys().next().value ?? null;
  }

  private async loadProfiles() {
    const engine = this.profileEngine();
    if (!engine || !this.registered) return;
    const c = this.engine(engine);
    try {
      // A failed read of the conflicts keeps the last list (the page never looks healthy because of it) and says so.
      let conflictsFailed: string | null = null;
      const [list, conflicts] = await Promise.all([ok(c.GET('/api/v1/profiles')),
        ok(c.GET('/api/v1/profile-conflicts')).catch((e: unknown) => { conflictsFailed = errText(e); return null; })]);
      if (conflicts) this.openConflicts = conflicts;
      const open = new Set(this.openConflicts.map(x => x.profile));
      this.problem('conflicts', conflictsFailed ? `Open conflicts could not be read: ${conflictsFailed}` : null);
      const docs = await Promise.all(list.map(async p => {
        try { return await ok(c.GET('/api/v1/profiles/{profile}', { params: { path: { profile: p.name } } })); } catch { return null; }
      }));
      const projects = docs.filter((d): d is ProfileResponse => d !== null).map(d => toProfile(d, open.has(d.name))).sort((a, b) => a.name.localeCompare(b.name));
      this.emit({ projects, conflicts: this.conflictView(), sync: { when: new Date().toISOString().slice(11, 16), remote: this.slices.get(engine)?.view.name ?? '', rev: '' } });
      this.problem('projects', null);
    } catch (e) {
      this.problem('projects', errText(e));
    }
  }

  /** The open conflicts with the latest agent this device started on each. */
  private conflictView(): ProfileConflict[] {
    const host = (engine: string) => this.slices.get(engine)?.view.name ?? engine;
    return this.openConflicts.map(c => {
      const d = this.dispatches.filter(x => x.id === c.id).at(-1);
      return toConflict(c, d ? toDispatch(d, host) : null);
    });
  }

  /** The agents this device started on profile conflicts; an agent without the route has none. */
  private async loadDispatches() {
    if (!this.registered) return;
    try {
      this.dispatches = await ok(this.agent.GET('/api/profiles/conflicts/status'));
      this.emit({ conflicts: this.conflictView() });
    } catch { /* none to show */ }
  }

  /** The upstream config repos as the agent's last refresh found them; an agent without them shows none. */
  private async loadUpstream() {
    if (!this.registered) return;
    try {
      this.showUpstream(await ok(this.agent.GET('/api/upstream')));
    } catch { /* none to show */ }
  }

  private showUpstream(v: UpstreamView) {
    const before = this.s.upstream?.when;
    const upstream = toUpstream(v);
    this.emit({ upstream });
    // A refresh that ended merges upstream changes into the profiles: read them again.
    if (upstream && !upstream.running && upstream.when !== before) void this.loadProfiles();
  }

  /** Reads one engine; a second call while one runs makes it read once more afterwards. */
  refreshEngine(id: string): Promise<void> {
    const running = this.refreshing.get(id);
    if (running) { this.again.add(id); return running; }
    const p = this.readEngine(id).finally(() => {
      this.refreshing.delete(id);
      if (this.again.delete(id)) void this.refreshEngine(id);
    });
    this.refreshing.set(id, p);
    return p;
  }

  private async readEngine(id: string) {
    const sl = this.slices.get(id);
    if (!sl) return;
    const c = this.engine(id);
    try {
      sl.me = await ok(c.GET('/api/v1/whoami'));
    } catch (e) {
      sl.problem = e instanceof ApiError && e.status === 401 && !sl.view.enrolled && !sl.view.signedIn
        ? 'Sign in required — open Hosts to sign in'
        : errText(e);
      sl.vmsLoaded = true;
      this.compose();
      return;
    }
    const [health, vms, jobs, upd] = await Promise.allSettled([
      ok(c.GET('/api/v1/health')), ok(c.GET('/api/v1/vms', { params: { query: { kind: 'all' } as never } })), ok(c.GET('/api/v1/jobs')), ok(c.GET('/api/v1/me/updates')),
    ]);
    sl.problem = null;
    if (health.status === 'fulfilled') sl.health = health.value;
    if (vms.status === 'fulfilled') sl.all = vms.value; else sl.problem = errText(vms.reason);
    if (jobs.status === 'fulfilled') sl.jobs = mergeJobs(sl.ended, jobs.value.filter(j => ended(j) || !sl.lost.has(j.id)));
    if (upd.status === 'fulfilled') sl.autoReprovision = upd.value.autoReprovision;
    const me = sl.me.name.toLowerCase();
    sl.mine = sl.all.filter(v => v.kind !== 'child' && v.owner.toLowerCase() === me && !v.deleting);
    sl.vmsLoaded = true;
    // Publish the VMs as soon as their list arrives so the pop-out and overview never wait on per-VM and admin calls.
    this.compose();
    await Promise.all([
      ...sl.mine.map(async v => {
        const path = { params: { path: { name: v.name } } };
        const known = sl.parts.get(v.name) ?? {};
        // The disk and boot settings are read once (the boot answer asks the hypervisor) and again after a save. VS Code
        // web's live state (the guest's unit and configured port, over SSH) is read once per running VM and again after a switch.
        const [status, update, backups, settings, desired, agents, disk, boot, vscodeWeb] = await Promise.allSettled([
          ok(c.GET('/api/v1/vms/{name}/provision-status', path)), ok(c.GET('/api/v1/vms/{name}/update', path)),
          ok(c.GET('/api/v1/vms/{name}/backups', path)), ok(c.GET('/api/v1/vms/{name}/backups/settings', path)),
          ok(c.GET('/api/v1/vms/{name}/desired', path)), ok(c.GET('/api/v1/vms/{name}/agents', path)),
          known.disk === undefined ? ok(c.GET('/api/v1/vms/{name}/disk', path)) : Promise.resolve(known.disk),
          known.boot === undefined ? ok(c.GET('/api/v1/vms/{name}/boot', path)) : Promise.resolve(known.boot),
          known.vscodeWeb == null && v.state === 'running' ? ok(c.GET('/api/v1/vms/{name}/vscode-web', path)) : Promise.resolve(known.vscodeWeb ?? null),
        ]);
        const old = sl.parts.get(v.name) ?? {};
        const problems: Vm['problems'] = {};
        if (status.status === 'rejected') problems.status = errText(status.reason);
        if (backups.status === 'rejected') problems.backups = errText(backups.reason);
        if (desired.status === 'rejected') problems.settings = errText(desired.reason);
        if (agents.status === 'rejected') problems.agents = errText(agents.reason);
        sl.parts.set(v.name, {
          status: status.status === 'fulfilled' ? status.value : old.status,
          update: update.status === 'fulfilled' ? update.value : old.update,
          backups: backups.status === 'fulfilled' ? backups.value.backups : old.backups,
          backupSettings: settings.status === 'fulfilled' ? settings.value : old.backupSettings,
          desired: desired.status === 'fulfilled' ? desired.value : old.desired,
          agents: agents.status === 'fulfilled' ? agents.value : old.agents,
          // A host without the routes (an older engine) answers null: shown as before, never asked again until a save.
          disk: disk.status === 'fulfilled' ? disk.value : old.disk ?? null,
          boot: boot.status === 'fulfilled' ? boot.value : old.boot ?? null,
          vscodeWeb: vscodeWeb.status === 'fulfilled' ? vscodeWeb.value : old.vscodeWeb ?? null,
          problems,
        });
      }),
      !sl.kind ? ok(c.GET('/api/v1/host/capabilities')).then(cap => {
        const hc = cap as HostCapabilities;
        sl.kind = hostKind(hc);
        sl.storageMoveSupported = Boolean(hc.policy?.storageMove);
      }, () => { /* shown without its kind */ }) : Promise.resolve(),
    ]);
    // A failed job's VM (or one whose job has warnings) is asked once for its repair session, which may have run
    // before this page opened; events follow it from there.
    for (const v of sl.mine) {
      const newest = this.newestJob(sl, v.name);
      if (newest && repairable(newest) && !sl.repairChecked.has(newest.id)) {
        sl.repairChecked.add(newest.id);
        void this.readRepair(id, v.name);
      }
    }
    if (sl.me.role === 'admin') {
      this.compose();
      sl.admin = await this.readAdmin(c, sl);
    } else {
      sl.admin = null;
    }
    this.compose();
  }

  private async readAdmin(c: EngineClient, sl: Slice): Promise<AdminData> {
    const prev = sl.admin;
    const [users, status, updates, media, audit, usage, config, https, windows, isos, lanRes] = await Promise.allSettled([
      ok(c.GET('/api/v1/users')),
      ok(c.GET('/api/v1/host/status')) as Promise<HostStatus>,
      ok(c.GET('/api/v1/host/updates/status')),
      ok(c.GET('/api/v1/media')),
      ok(c.GET('/api/v1/audit', { params: { query: { limit: 100 } } })),
      ok(c.GET('/api/v1/host/usage', { params: { query: { window: sl.usageWindow } } })),
      ok(c.GET('/api/v1/host/config')) as Promise<HostConfig>,
      ok(c.GET('/api/v1/host/https')),
      ok(c.GET('/api/v1/host/windows')) as Promise<HostWindows>,
      ok(c.GET('/api/v1/host/iso-catalog')) as Promise<IsoCatalog>,
      // Only a solo install's engine has the LAN switch; any other answers 409.
      ok(c.GET('/api/v1/host/lan-access')),
    ]);
    const lan = lanRes.status === 'fulfilled' ? lanRes.value.enabled : undefined;
    let hostUsers = prev?.users ?? [];
    if (users.status === 'fulfilled') {
      hostUsers = await Promise.all((users.value as UserDetail[]).map(async u => {
        let tokens: TokenSummary[] = [];
        try { tokens = await ok(c.GET('/api/v1/users/{name}/tokens', { params: { path: { name: u.name } } })); } catch { /* listed without tokens */ }
        return toHostUser(u, tokens);
      }));
    }
    const failed = [users, status, updates, media, audit, usage, config, https, windows, isos].find(r => r.status === 'rejected') as PromiseRejectedResult | undefined;
    if (failed && !sl.problem) sl.problem = errText(failed.reason);
    return {
      users: hostUsers,
      status: status.status === 'fulfilled' ? status.value : prev?.status ?? null,
      updates: updates.status === 'fulfilled' ? updates.value : prev?.updates ?? null,
      media: media.status === 'fulfilled' ? media.value : prev?.media ?? [],
      audit: audit.status === 'fulfilled' ? audit.value : prev?.audit ?? [],
      usage: usage.status === 'fulfilled' ? toUsage(usage.value as UsageSummary, sl.usageWindow) : prev?.usage ?? { window: sl.usageWindow, byUser: [], byVm: [] },
      config: config.status === 'fulfilled' ? toConfig(config.value) : prev?.config ?? [],
      https: https.status === 'fulfilled' ? https.value : prev?.https ?? null,
      windows: windows.status === 'fulfilled' ? toWindows(windows.value) : prev?.windows ?? { winKeys: [], winGuests: [] },
      isos: isos.status === 'fulfilled' ? toIsos(isos.value) : prev?.isos ?? [],
      lan,
      repairAuto: config.status === 'fulfilled' ? (config.value as HostConfig).repair?.auto ?? true : prev?.repairAuto,
      repairChat: config.status === 'fulfilled' ? (config.value as HostConfig).repair?.chat ?? false : prev?.repairChat,
      vmStorageRoot: config.status === 'fulfilled' ? ((config.value as HostConfig).storage?.vmStorageRoot ?? null) : prev?.vmStorageRoot,
    };
  }

  /** Builds the state from the slices. */
  private compose() {
    const vms: Vm[] = [];
    const jobs: (Job & { at: string })[] = [];
    const hosts: Host[] = [];
    const names = new Map<string, number>();
    for (const sl of this.slices.values()) for (const v of sl.mine) names.set(v.name, (names.get(v.name) ?? 0) + 1);
    const now = Date.now();
    for (const [engine, sl] of this.slices) {
      const hv = hostVersion(sl.health);
      for (const r of sl.mine) {
        const id = names.get(r.name) === 1 ? r.name : vmKey(engine, r.name);
        const v = toVm(id, engine, r, sl.all, hv, sl.parts.get(r.name) ?? {});
        const link = this.links.get(vmKey(engine, r.name.toLowerCase()));
        if (link) {
          const l = toLink(link.c, link.share);
          v.forwards = l.forwards;
          v.link = l.link;
          v.sharing = { ...v.sharing, mic: l.mic, smb: l.smb };
        }
        if (this.linkProblem) v.problems = { ...v.problems, connection: this.linkProblem };
        const t = this.transit.get(id);
        if (t && t.until > now && v.power !== (t.power === 'starting' ? 'on' : 'off')) v.power = t.power;
        else this.transit.delete(id);
        for (const c of v.children) {
          const ck = `child:${engine}/${c.name.toLowerCase()}`;
          const ct = this.transit.get(ck);
          if (ct && ct.until > now && c.power !== (ct.power === 'starting' ? 'on' : 'off')) c.power = ct.power;
          else this.transit.delete(ck);
        }
        vms.push(v);
        // The newest VM job of this VM decides what its pages show.
        const newest = this.newestJob(sl, r.name);
        if (newest) {
          const key = jobKey(engine, newest.id);
          const st = this.started.get(key);
          const job = toJob(key, id, newest, st?.kind);
          if (job) {
            this.withRepair(sl, r.name, newest, job);
            job.pct = Math.max(job.pct, this.jobPct.get(key) ?? 0);
            this.jobPct.set(key, job.pct);
          }
          if (job && !this.dismissed.has(key)) jobs.push({ ...job, from: st?.from, to: st?.to, at: newest.created });
        }
        // A start asked for here and not answered yet: working at once, after whatever the VM showed.
        const pending = this.starting.get(vmKey(engine, r.name.toLowerCase()));
        if (pending) {
          jobs.push({ id: `starting:${id}`, vmId: id, kind: pending, state: 'running', step: 'Starting', stepIndex: 0, stepCount: 1, pct: 0, log: [], error: null,
            repair: null, pending: true, at: '9999' });
        }
      }
      hosts.push(this.host(engine, sl));
    }
    jobs.sort((a, b) => a.at.localeCompare(b.at));
    const auto = [...this.slices.values()].map(s => s.autoReprovision).filter(x => x !== null);
    const hostAuto = [...this.slices.values()].filter(s => s.me?.role === 'admin' && s.admin?.updates).map(s => s.admin!.updates!.auto);
    const autoUpdate = this.deviceAutoUpdate && auto.every(Boolean) && hostAuto.every(Boolean);
    const autoUpdateTip = this.dismissedLoaded && this.deviceLoaded && !autoUpdate && !this.deviceAutoUpdate
      && !this.dismissed.has(AUTO_UPDATE_TIP_KEY) && !store.get(AUTO_UPDATE_TIP_STORE, false);
    this.emit({
      vms, hosts, jobs: jobs.map(({ at: _at, ...j }) => j),
      loading: this.isLoading(),
      autoUpdateTip,
      // On only when this device, every engine's reprovision of the user's VMs and every host the user administers
      // update by themselves; the switch sets all of them.
      prefs: { ...this.s.prefs, autoUpdate },
    });
  }

  private newestJob(sl: Slice, vm: string): JobResponse | undefined {
    const own = sl.jobs.filter(j => j.vmName?.toLowerCase() === vm.toLowerCase() && VM_JOB_KINDS.includes(j.kind));
    return own.sort((a, b) => a.created.localeCompare(b.created)).at(-1);
  }

  /** The repair session of this VM that belongs to the job: the one on a failed job or a job with warnings, or, on
      the job the engine started after a fix, the fix. A session of another job or VM is never shown here. */
  private withRepair(sl: Slice, vm: string, raw: JobResponse, job: Job) {
    const rep = sl.repairs.get(vm.toLowerCase());
    if (raw.state === 'failed' || job.warnings?.length) {
      const own = rep && rep.sess.jobId === raw.id ? rep : null;
      job.repair = own ? toRepair(own.sess, own.lines, sl.replying.has(own.sess.id)) : null;
      job.canRepair = repairable(raw) && !sl.repairStarting.has(raw.id) && (!own || (own.sess.state === 'ended' && own.sess.outcome !== 'fixed'));
    } else if (rep && rep.sess.retryJobId === raw.id && rep.sess.state === 'ended' && rep.sess.outcome === 'fixed') {
      job.repair = toRepair(rep.sess, rep.lines);
    }
  }

  private host(engine: string, sl: Slice): Host {
    const a = sl.admin;
    const admin = sl.me?.role === 'admin';
    const st = toStatus(a?.status ?? null);
    const u = a?.updates ?? null;
    return {
      id: engine,
      name: sl.view.name,
      kind: sl.kind,
      version: hostVersion(sl.health),
      // A host of the old stack calls the stable channel "main"; the engine reads both the same (ReleaseChannel).
      channel: u?.channel === 'main' ? 'stable' : u?.channel ?? '–',
      admin,
      address: sl.view.url,
      signIn: 'token',
      vmCount: admin ? sl.all.filter(v => v.kind !== 'child').length : sl.mine.length,
      health: st.health,
      capacity: st.capacity,
      users: a?.users ?? [],
      vms: admin ? sl.all.map(toHostVm) : [],
      media: (a?.media ?? []).map(toMedia),
      isos: a?.isos ?? [],
      winKeys: a?.windows.winKeys ?? [],
      winGuests: a?.windows.winGuests ?? [],
      jobs: admin ? sl.jobs.map(toHostJob).reverse() : [],
      audit: (a?.audit ?? []).map(x => ({ at: x.at.slice(0, 16).replace('T', ' '), actor: x.actor, action: x.action, target: x.target })),
      usage: a?.usage ?? { window: sl.usageWindow, byUser: [], byVm: [] },
      config: a?.config ?? [],
      cert: a?.https ? toCert(a.https, new Date()) : null,
      updates: u ? toUpdates(u) : [],
      updating: updateRunning(u?.current),
      updateTo: admin ? (u?.available && u.available.commit !== u.installed.commit ? u.available.version : null) : null,
      problem: sl.problem,
      ...(a?.lan !== undefined ? { lan: a.lan } : {}),
      ...(admin && a?.repairAuto !== undefined ? { repairAuto: a.repairAuto } : {}),
      ...(admin && a?.repairChat !== undefined ? { repairChat: a.repairChat } : {}),
      ...(admin && a?.vmStorageRoot !== undefined ? { vmStorageRoot: a.vmStorageRoot } : {}),
      ...(sl.storageMoveSupported ? { storageMoveSupported: true } : {}),
    };
  }

  /* --- events --- */

  /** One event from `/api/events`. Public for tests. An engine's change names what changed, never the state:
      the thing is read again through the proxy. */
  onEvent(type: string, ev: AgentEventData | null) {
    const data = (ev?.data ?? null) as Loose | null;
    const engine = ev?.engine ?? null;
    const id = typeof data?.id === 'string' ? data.id : null;
    switch (type) {
      case 'agent': case 'reset': void this.load(); return;
      case 'update': void this.loadDevice(); return;
      case 'notices': void this.loadDismissed(); return;
      case 'connections': void this.loadConnections(); return;
      case 'vault.approval.added': case 'vault.approval.ended': case 'vault.entry-request.added': case 'vault.entry-request.ended':
      case 'vault.file.added': case 'vault.file.ended':
        // Answered on another surface (or at the engine): it leaves this one at once, also where the engine is not read.
        if (type.endsWith('ended') && engine && id) this.ended(requestKey(engine, id));
        void this.loadRequests();
        if (type.endsWith('ended')) void this.loadVault();
        return;
      case 'pairing': return this.onPairing(data);
      case 'engine-setup':
        this.setupWake?.();
        // The upgrade's engine step shows the setup's progress (R2).
        if (this.s.upgrade) void this.followUpgrade();
        return;
      case 'upgrade':
        if (data && typeof data.id === 'string' && typeof data.label === 'string' && this.upgradeItems) {
          this.upgradeItems.set(data.id, toUpgradeItem(data as never));
        }
        void this.followUpgrade();
        return;
      case 'repair.started': case 'repair.output': case 'repair.ended': {
        const vm = typeof data?.vm === 'string' ? data.vm : null;
        if (engine && vm && id && this.slices.has(engine)) void this.readRepair(engine, vm, id);
        return;
      }
      case 'agent-sign-in.output': case 'agent-sign-in.ended': {
        const at = this.signInAt;
        const vm = typeof data?.vm === 'string' ? data.vm : null;
        // Its output may come before the start's answer named the session.
        if (at && engine === at.engine && vm?.toLowerCase() === at.vm.toLowerCase() && (id === at.id || at.id === null)) void this.readSignIn();
        return;
      }
      case 'upstream': void this.loadUpstream(); return;
      case 'profiles':
        // A sync pass ended or an agent started on a conflict changed state: both are read again.
        void this.loadDispatches();
        void this.loadProfiles();
        return;
      case 'agent-notice.changed': case 'vm.agents.changed': {
        // A report changed the VM's agents, or a lost sign-in appeared, cleared or was put away (on any device): the
        // VM's agents again.
        const vm = typeof data?.vm === 'string' ? data.vm : null;
        if (engine && vm && this.slices.has(engine)) void this.readAgents(engine, vm);
        return;
      }
      case 'job.started': case 'job.progress': case 'job.ended':
        if (engine && id && this.slices.has(engine)) void this.readJob(engine, id);
        return;
      case 'backup.added': case 'backup.removed': {
        const vm = typeof data?.vm === 'string' ? data.vm : null;
        if (engine && vm && this.slices.has(engine)) void this.readBackups(engine, vm);
        else if (engine && this.slices.has(engine)) void this.refreshEngine(engine);
        return;
      }
      case 'job.lost':
        if (engine && id) this.slices.get(engine)?.lost.add(id);
        if (engine && this.slices.has(engine)) void this.refreshEngine(engine);
        return;
      case 'engine.reset':
        if (engine && engine === this.signInAt?.engine) void this.readSignIn();
        if (engine && this.slices.has(engine)) {
          // An engine restart ends every repair session: forget them, and ask each failed job's VM again.
          const sl = this.slices.get(engine)!;
          sl.repairs.clear();
          sl.repairChecked.clear();
          void this.refreshEngine(engine);
          void this.loadRequests();
        }
        return;
      case 'vm.created': case 'vm.changed': case 'vm.power': case 'vm.deleted': case 'update.offered': case 'update.finished':
        if (engine && this.slices.has(engine)) void this.refreshEngine(engine);
        return;
    }
  }

  /* --- the one-time upgrade --- */

  /** Reads where the one-time upgrade stands; true while its dialog holds the screen. An agent without the
      upgrade, or an install that is new or converted, shows the normal screens: once converted at once, on every
      surface, with the move's notes as a card (R9). */
  private async loadUpgrade(): Promise<boolean> {
    let v: UpgradeView;
    try {
      v = await ok(this.agent.GET('/api/upgrade'));
    } catch (e) {
      if (!this.s.upgrade) return false;
      this.upgradeProblem = errText(e);
      this.composeUpgrade();
      return true;
    }
    if (!v.legacy || v.stage === 'converted') {
      const was = this.s.upgrade !== null;
      this.upgradeView = null;
      this.upgradeCode = null;
      this.upgradeItems = null;
      this.upgradeProblem = null;
      this.watchWriters(false);
      const notes = v.legacy ? v.notes : [];
      if (was || notes.join('\n') !== (this.s.movedNotes ?? []).join('\n')) this.emit({ upgrade: null, movedNotes: notes });
      if (was) this.note('Moved over');
      return false;
    }
    this.upgradeView = v;
    this.composeUpgrade();
    if (this.s.upgrade?.step === 'recovery' && !this.upgradeCode && !this.upgradeBusy && !v.running) await this.reissueUpgradeCode();
    return true;
  }

  /** True while this page is hidden: a pre-warmed tray pop-out, or a window in the background. A new code would
      silently replace the one another (visible) window shows, so the reissue waits until this page shows, and then
      runs only if a code is still needed. */
  private deferWhileHidden(again: () => void): boolean {
    if (this.disposed) return true;
    if (typeof document === 'undefined' || !document.hidden) return false;
    if (!this.stopHiddenReissue) {
      const onVisible = () => {
        if (document.hidden) return;
        const run = this.hiddenReissue;
        this.stopHiddenReissue?.();
        if (!this.disposed) run?.();
      };
      document.addEventListener('visibilitychange', onVisible);
      this.stopHiddenReissue = () => {
        document.removeEventListener('visibilitychange', onVisible);
        this.stopHiddenReissue = null;
        this.hiddenReissue = null;
      };
    }
    this.hiddenReissue = again;
    return true;
  }

  /** The first run's reissue once a hidden page shows: only while the setup is still unconfirmed and no code is on screen. */
  private async reissueFirstRunIfNeeded() {
    const fr = this.s.firstRun;
    if (fr && (fr.busy || (fr.step === 'code' && fr.code))) return;
    try {
      const st = await ok(this.agent.GET('/api/state'));
      if (!st.device.registered || !st.device.recoveryUnconfirmed) return;
      await this.reissueFirstRunCode(st.device.account ?? null);
    } catch (e) {
      if (this.s.firstRun) this.emit({ firstRun: { ...this.s.firstRun, problem: errText(e) } });
    }
  }

  /** The recovery step after a reload: set up already but the code never confirmed. A new code replaces it; the old one
      stops working. Nothing happens before the setup (the device-name form runs it). */
  private async reissueUpgradeCode() {
    if (this.issuing) return;
    if (this.deferWhileHidden(() => void this.reissueUpgradeCode())) return;
    this.issuing = true;
    try {
      const st = await ok(this.agent.GET('/api/state'));
      if (!st.device.registered || !st.device.recoveryUnconfirmed || this.upgradeCode) return;
      // The page may have been hidden while the state was read.
      if (this.deferWhileHidden(() => void this.reissueUpgradeCode())) return;
      const r = await ok(this.agent.POST('/api/device/recovery-code/again'));
      this.upgradeCode = codeGroups(r.recoveryCode);
      this.codeIssue = r.issue;
      this.upgradeProblem = null;
    } catch (e) {
      // Confirmed meanwhile (another window): the agent's view goes on.
      if (!(e instanceof ApiError && e.code === 'recovery-confirmed')) this.upgradeProblem = errText(e);
    } finally {
      this.issuing = false;
    }
    this.composeUpgrade();
  }

  /** The first run's code after a reload, as above. */
  private async reissueFirstRunCode(account: string | null) {
    if (this.issuing) return;
    if (this.deferWhileHidden(() => void this.reissueFirstRunIfNeeded())) {
      // A code on screen is the one being replaced (code-replaced), and a busy step blocks the retry: clear both so
      // the retry runs once the page shows.
      const fr = this.s.firstRun;
      if (fr && (fr.busy || fr.code)) this.emit({ firstRun: { ...fr, busy: false, code: null } });
      return;
    }
    this.issuing = true;
    const base = { step: 'code' as const, localAddress: null, thisPc: null, restart: null, pairing: null, account };
    this.emit({ firstRun: { ...base, busy: true, problem: null, code: null } });
    try {
      const r = await ok(this.agent.POST('/api/device/recovery-code/again'));
      this.codeIssue = r.issue;
      this.emit({ firstRun: { ...base, busy: false, problem: null, code: codeGroups(r.recoveryCode) } });
    } catch (e) {
      if (e instanceof ApiError && e.code === 'recovery-confirmed') {
        // Confirmed meanwhile (another window): the normal screens.
        this.issuing = false;
        this.emit({ firstRun: null });
        await this.load();
        return;
      }
      this.emit({ firstRun: { ...base, busy: false, problem: errText(e), code: null } });
    } finally {
      this.issuing = false;
    }
  }

  /** After an upgrade event or a step: the dialog follows the agent; when the conversion is done the normal screens load. */
  private async followUpgrade() {
    const was = this.s.upgrade !== null;
    if (!(await this.loadUpgrade()) && was) await this.load();
  }

  private composeUpgrade() {
    const v = this.upgradeView;
    if (!v) return;
    const step = upgradeStep(v, this.upgradeCode !== null) ?? 'convert';
    const running = this.upgradeBusy || v.running;
    const failedItems = step === 'convert' && v.steps.find(x => x.id === 'convert')?.state === 'failed';
    const error = running ? null : this.upgradeProblem ?? v.error ?? (failedItems ? 'Some items did not move over' : null);
    const live = this.upgradeItems && (running || !v.items.length) ? [...this.upgradeItems.values()] : null;
    const found = v.found ? { vms: [...v.found.localVms, ...v.found.remoteVms], stayOld: v.found.stayOld ?? [], profiles: v.found.profiles.length, vault: v.found.vault } : null;
    const engineStep = v.steps.find(x => x.id === 'engine');
    const restart = step === 'engine' && !running && !this.restartLater && engineStep?.state === 'restart' ? engineStep.message ?? RESTART_LINE : null;
    this.emit({
      upgrade: {
        step, running, error, code: step === 'recovery' ? this.upgradeCode : null, writers: step === 'close' ? v.oldWriters : [],
        items: live ?? v.items.map(toUpgradeItem), found,
        oldHosts: step === 'convert' ? v.oldHosts : [], restart,
        progress: running && v.progress ? { pct: v.progress.percent, label: v.progress.label } : null,
      },
    });
    this.watchWriters(step === 'close' && !running);
  }

  /** While the dialog waits for the old programs to close: asks the agent every two seconds which are still open. */
  private watchWriters(on: boolean) {
    if (!on) {
      if (this.writersTimer) clearTimeout(this.writersTimer);
      this.writersTimer = null;
      return;
    }
    if (this.writersTimer || !(this.opts.pollMs ?? 60000)) return;
    this.writersTimer = setTimeout(() => {
      this.writersTimer = null;
      void (async () => {
        try {
          const w = await ok(this.agent.GET('/api/upgrade/writers'));
          const shown = this.s.upgrade?.writers ?? [];
          if (!w.open.length || w.open.join('\n') !== shown.join('\n')) { await this.loadUpgrade(); return; }
        } catch { /* asked again in a moment */ }
        this.watchWriters(this.s.upgrade?.step === 'close' && !this.s.upgrade.running);
      })();
    }, 2000);
  }

  /** Runs the step the agent reports as the current one, or goes on from the shown recovery code. Nothing else:
      no step is skipped, and the conversion starts only after the agent says no old program is open. */
  upgradeNext(input?: { deviceName?: string }) {
    const u = this.s.upgrade, v = this.upgradeView;
    if (!u || !v || u.running) return;
    const step = u.step;
    if (step === 'recovery' && !this.upgradeCode && !v.running && this.issuing) return;
    this.upgradeBusy = true;
    this.upgradeProblem = null;
    this.composeUpgrade();
    void (async () => {
      try {
        if (step === 'engine') { this.restartLater = false; await ok(this.agent.POST('/api/upgrade/engine')); }
        else if (step === 'recovery' && this.upgradeCode) {
          // The user confirmed the code is kept: the agent counts the step done, and the code leaves the state here.
          try {
            await ok(this.agent.POST('/api/device/recovery-code/kept', { body: { issue: this.codeIssue } }));
          } catch (e) {
            // Another window asked for a newer code: this one stopped working; the current one is shown instead.
            if (e instanceof ApiError && e.code === 'code-replaced') this.upgradeCode = null;
            throw e;
          }
          this.upgradeCode = null;
        } else if (step === 'recovery') {
          const deviceName = input?.deviceName?.trim() ?? '';
          if (!v.storeEngine) throw new Error('No engine holds the account yet; run the first step again');
          if (!deviceName) throw new Error('Name this device');
          const r = await ok(this.agent.POST('/api/device/setup', { body: { engine: v.storeEngine, deviceName } }));
          this.upgradeCode = codeGroups(r.recoveryCode);
          this.codeIssue = r.issue;
        } else if (step === 'convert') {
          const w = await ok(this.agent.GET('/api/upgrade/writers'));
          if (w.open.length) throw new Error(`Close these first: ${w.open.join(', ')}`);
          this.upgradeItems = new Map();
          await ok(this.agent.POST('/api/upgrade/convert', { body: {} }));
        }
      } catch (e) {
        this.upgradeProblem = errText(e);
      } finally {
        this.upgradeBusy = false;
      }
      await this.followUpgrade();
    })();
  }

  /** The move's notes are put away, here and on every other surface (the agent tells them). */
  readMovedNotes() {
    if (!this.s.movedNotes?.length) return;
    this.emit({ movedNotes: [] });
    void ok(this.agent.POST('/api/upgrade/notes/read')).catch((e: unknown) => this.note(errText(e)));
  }

  /* --- the repair agent --- */

  /** Reads a VM's repair session after an event (or once for a failed job): one read per VM at a time, the lines
      after the last one read when it is the same session, all of them for a new one. */
  private readRepair(engine: string, vm: string, id?: string): Promise<void> {
    const key = vmKey(engine, vm.toLowerCase());
    const next = (this.repairReads.get(key) ?? Promise.resolve()).then(() => this.fetchRepair(engine, vm, id));
    this.repairReads.set(key, next);
    return next;
  }

  private async fetchRepair(engine: string, vm: string, id?: string) {
    const sl = this.slices.get(engine);
    const own = sl?.mine.find(v => v.name.toLowerCase() === vm.toLowerCase());
    if (!sl || !own) return;
    const key = own.name.toLowerCase();
    const c = this.engine(engine);
    const known = sl.repairs.get(key);
    const one = (sid: string) => ok(c.GET('/api/v1/vms/{name}/repair/{id}', { params: { path: { name: own.name, id: sid } } }));
    let r: RepairSession;
    try {
      if (id && known?.sess.id !== id) r = await one(id);
      else {
        r = await ok(c.GET('/api/v1/vms/{name}/repair', { params: { path: { name: own.name }, query: { after: known?.last ?? 0 } } }));
        if (known && r.id !== known.sess.id && known.last > 0) r = await one(r.id);
      }
    } catch {
      return; // none (404 no-repair), or not readable now: the job shows its log
    }
    this.storeRepair(sl, key, r);
    this.compose();
  }

  /** Keeps a session's lines; one of another VM, or older than the one known, is not taken. */
  private storeRepair(sl: Slice, key: string, r: RepairSession) {
    if (r.vm.toLowerCase() !== key) return;
    const known = sl.repairs.get(key);
    const { lines, ...sess } = r;
    if (known && known.sess.id !== r.id && known.sess.started > r.started) return;
    const same = known?.sess.id === r.id;
    const kept = same ? [...known!.lines, ...lines.filter(l => l.seq > known!.last)] : lines;
    // A late answer read before the session ended (a start's own answer) does not bring an ended session back.
    const keep = same && known!.sess.state === 'ended' && sess.state !== 'ended' ? known!.sess : sess;
    sl.repairs.set(key, { sess: keep, lines: kept, last: kept.at(-1)?.seq ?? (same ? known!.last : 0) });
  }

  /** The failed job behind a key and the session that belongs to it, all from the one engine and VM the job names. */
  private repairOf(key: string) {
    const job = this.s.jobs.find(j => j.id === key);
    const ref = job && this.vmRef(job.vmId);
    if (!job || !ref) return null;
    const [engine, id] = splitJobKey(key);
    const sl = this.slices.get(engine);
    const raw = sl?.jobs.find(j => j.id === id);
    if (engine !== ref.engine || !sl || !raw) return null;
    const rep = sl.repairs.get(ref.name.toLowerCase());
    return { job, engine, sl, vm: ref.name, raw, rep: rep && rep.sess.jobId === raw.id ? rep : null };
  }

  /** "Let an agent fix it": the engine starts the agent on the VM's latest failed job, or its job with warnings. One the
      host started meanwhile is followed instead. */
  startRepair(key: string) {
    const x = this.repairOf(key);
    if (!x || !repairable(x.raw) || !x.job.canRepair) return;
    x.sl.repairStarting.add(x.raw.id);
    this.compose();
    const c = this.engine(x.engine);
    void this.run(async () => {
      try {
        const r = await ok(c.POST('/api/v1/vms/{name}/repair', { params: { path: { name: x.vm } } }));
        this.storeRepair(x.sl, x.vm.toLowerCase(), r);
      } catch (e) {
        const sid = e instanceof ApiError && e.code === 'repair-running' ? e.body?.sessionId : null;
        if (typeof sid !== 'string') throw e;
        await this.readRepair(x.engine, x.vm, sid);
      }
    }).finally(() => { x.sl.repairStarting.delete(x.raw.id); this.compose(); });
  }

  /** One reply, only while the session waits for one, to that session on that VM. */
  replyRepair(key: string, text: string) {
    const t = text.trim();
    const x = this.repairOf(key);
    if (!t || !x?.rep || x.rep.sess.state !== 'waiting' || x.sl.replying.has(x.rep.sess.id)) return;
    const sid = x.rep.sess.id;
    x.sl.replying.add(sid);
    this.compose();
    void this.run(() => ok(this.engine(x.engine).POST('/api/v1/vms/{name}/repair/{id}/reply', { params: { path: { name: x.vm, id: sid } }, body: { text: t } })))
      .then(async done => {
        const cur = x.sl.repairs.get(x.vm.toLowerCase());
        if (done && cur?.sess.id === sid && cur.sess.state === 'waiting') cur.sess = { ...cur.sess, state: 'working' };
        x.sl.replying.delete(sid);
        this.compose();
        await this.readRepair(x.engine, x.vm, sid);
      });
  }

  stopRepair(key: string) {
    const x = this.repairOf(key);
    if (!x?.rep || x.rep.sess.state === 'ended') return;
    const sid = x.rep.sess.id;
    void this.run(() => ok(this.engine(x.engine).DELETE('/api/v1/vms/{name}/repair/{id}', { params: { path: { name: x.vm, id: sid } } })))
      .then(() => this.readRepair(x.engine, x.vm, sid));
  }

  /* --- signing in to the coding agents --- */

  /** The sign-in this device follows: where it runs, and its session and the revision read once the engine named it.
      `forward`: the device agent's forward of its redirect (11.8, "No pasted code"), asked for once per sign-in. */
  private signInAt: SignInAt | null = null;
  private signInReads: Promise<void> = Promise.resolve();

  /** One at a time: the engine ends a sign-in already running on the VM. OpenCode asks for an OpenRouter key first
      (nothing runs on the VM until it is given); `list` is OpenCode's own list. */
  signIn(vmId: string, agent: AgentId, how?: 'list') {
    if (agent === 'opencode' && how !== 'list') {
      if (this.signInAt) this.closeSignIn();
      this.emit({ signIn: { vmId, agent, state: 'key', text: '' } });
      return;
    }
    this.startSignIn(vmId, agent, { browser: true });
  }

  signInWithKey(vmId: string, key: string) {
    if (key) this.startSignIn(vmId, 'opencode', { browser: true, provider: 'openrouter', secret: key });
  }

  /** This device forwards a sign-in's loopback redirect, so the engine is told it may use a browser sign-in
      (`browser`); Codex's start without it is the fallback when the forward fails. A secret (OpenRouter's key) goes
      to the sign-in once the engine named it, and is dropped then. */
  private startSignIn(vmId: string, agent: AgentId, o: { browser: boolean; provider?: 'openrouter'; secret?: string }) {
    const ref = this.vmRef(vmId);
    if (!ref) return;
    const at: SignInAt = { engine: ref.engine, vm: ref.name, vmId, agent, id: null, revision: -1, browser: o.browser, forward: 'none' };
    this.signInAt = at;
    this.emit({ signIn: { vmId, agent, state: 'starting', text: '' } });
    let secret = o.secret;
    void (async () => {
      try {
        const body = { browser: o.browser, ...(o.provider ? { provider: o.provider } : {}) };
        const r = await ok(this.engine(at.engine).POST('/api/v1/vms/{name}/agents/{agent}/sign-in', { params: { path: { name: at.vm, agent } }, body }));
        // Put away before the engine answered: it ends there too (one another start replaced is over already).
        if (this.signInAt !== at && r.state === 'running') this.endSignIn(at, r.id);
        if (secret && this.signInAt === at && r.state === 'running') {
          const input = { secret, session: r.id };
          secret = undefined;
          void this.run(() => ok(this.engine(at.engine).POST('/api/v1/vms/{name}/agents/{agent}/sign-in/input', { params: { path: { name: at.vm, agent } }, body: input })));
        }
        secret = undefined;
        this.storeSignIn(at, r);
      } catch (e) {
        secret = undefined;
        if (this.signInAt === at) this.emit({ signIn: { vmId, agent, state: 'failed', text: errText(e) } });
      }
    })();
  }

  /** Reads the followed sign-in after an event about it, one read at a time. */
  private readSignIn(): Promise<void> {
    const at = this.signInAt;
    if (!at) return this.signInReads;
    this.signInReads = this.signInReads.then(async () => {
      if (this.signInAt !== at) return;
      try {
        this.storeSignIn(at, await ok(this.engine(at.engine).GET('/api/v1/vms/{name}/agents/{agent}/sign-in', { params: { path: { name: at.vm, agent: at.agent } } })));
      } catch (e) {
        // Gone (another device started one, the engine restarted): over, with the last text.
        const cur = this.s.signIn;
        if (e instanceof ApiError && e.status === 404 && this.signInAt === at && cur) this.emit({ signIn: { ...cur, state: 'stopped' } });
      }
    });
    return this.signInReads;
  }

  /** Shows what the sign-in's terminal shows. One that signed in goes away; the VM's agents are read again. */
  private storeSignIn(at: SignInAt, r: AgentSignIn) {
    // Another one's, or older than what was read (answers may cross).
    if (this.signInAt !== at || r.agent !== at.agent || (at.id && at.id !== r.id) || r.revision < at.revision) return;
    at.id = r.id;
    at.revision = r.revision;
    const state: SignIn['state'] | 'done' = r.state === 'running' ? 'running' : r.outcome === 'done' ? 'done' : r.outcome === 'stopped' ? 'stopped' : 'failed';
    if (state !== 'running') {
      void this.readAgents(at.engine, at.vm);
      this.endForward(at);
    }
    if (state === 'done') {
      this.signInAt = null;
      this.emit({ signIn: null });
      return;
    }
    // The CLI opened a link that returns to its own port on the VM: this device forwards that port and opens it.
    if (state === 'running' && r.browser?.port && at.forward === 'none') {
      at.forward = 'asked';
      void this.forwardSignIn(at, r.id);
    }
    // An ended sign-in's terminal text is gone on the engine: the panel keeps what it showed last.
    const text = r.text || (r.state === 'running' ? '' : this.s.signIn?.text ?? '');
    this.emit({ signIn: { vmId: at.vmId, agent: at.agent, state, text, ...(state === 'running' && at.forward === 'open' ? { browser: true } : {}) } });
  }

  /** Asks the device agent to forward the sign-in's redirect and open its link. When it cannot (no link to the VM,
      the port taken here), the panel stays as it is: the CLI's text and the reply field; Codex, whose browser sign-in
      takes no pasted code, starts again with the device code. */
  private async forwardSignIn(at: SignInAt, session: string) {
    try {
      await ok(this.agent.POST('/api/connections/{engine}/{vm}/sign-in', { params: { path: { engine: at.engine, vm: at.vm } }, body: { agent: at.agent, session } }));
      if (this.signInAt !== at) { void this.agent.DELETE('/api/connections/{engine}/{vm}/sign-in', { params: { path: { engine: at.engine, vm: at.vm }, query: { session } } }).catch(() => {}); return; }
      at.forwarded = session;
      at.forward = 'open';
      const cur = this.s.signIn;
      if (cur?.state === 'running') this.emit({ signIn: { ...cur, browser: true } });
    } catch {
      if (this.signInAt !== at) return;
      at.forward = 'failed';
      if (at.agent === 'codex' && at.browser) this.startSignIn(at.vmId, at.agent, { browser: false });
    }
  }

  /** Closes the device's forward of a sign-in that is over, by its session: a newer sign-in's forward stays (the agent
      closes it by itself too). */
  private endForward(at: SignInAt) {
    if (at.forward !== 'open' || !at.forwarded) return;
    at.forward = 'failed';
    void this.agent.DELETE('/api/connections/{engine}/{vm}/sign-in', { params: { path: { engine: at.engine, vm: at.vm }, query: { session: at.forwarded } } }).catch(() => {});
  }

  /** Types into the followed sign-in, named by its session: input meant for it never reaches a newer one. */
  signInInput(input: SignInInput) {
    const at = this.signInAt;
    if (!at?.id || this.s.signIn?.state !== 'running') return;
    const body = { ...input, session: at.id };
    void this.run(() => ok(this.engine(at.engine).POST('/api/v1/vms/{name}/agents/{agent}/sign-in/input', { params: { path: { name: at.vm, agent: at.agent } }, body })));
  }

  closeSignIn() {
    const at = this.signInAt;
    const running = this.s.signIn?.state === 'running' || this.s.signIn?.state === 'starting';
    this.signInAt = null;
    this.emit({ signIn: null });
    // Before the engine named it, the start's answer ends it.
    if (at?.id && running) this.endSignIn(at, at.id);
    if (at) this.endForward(at);
  }

  dismissSignInNotice(vmId: string, agent: AgentId) {
    const ref = this.vmRef(vmId);
    if (!ref) return;
    void this.run(() => ok(this.engine(ref.engine).DELETE('/api/v1/vms/{name}/agents/{agent}/notice', { params: { path: { name: ref.name, agent } } })))
      .then(() => this.readAgents(ref.engine, ref.name));
  }

  /** Ends one sign-in on the engine, by its session: a newer one on the VM is left alone. */
  private endSignIn(at: { engine: string; vm: string; agent: AgentId }, session: string) {
    void this.engine(at.engine).DELETE('/api/v1/vms/{name}/agents/{agent}/sign-in', { params: { path: { name: at.vm, agent: at.agent }, query: { session } } }).catch(() => {});
  }

  /** The VM's coding agents again (versions, signed in). */
  private async readAgents(engine: string, vm: string) {
    const sl = this.slices.get(engine);
    if (!sl) return;
    try {
      const agents = await ok(this.engine(engine).GET('/api/v1/vms/{name}/agents', { params: { path: { name: vm } } }));
      const key = [...sl.parts.keys()].find(k => k.toLowerCase() === vm.toLowerCase()) ?? vm;
      sl.parts.set(key, { ...(sl.parts.get(key) ?? {}), agents });
      this.compose();
    } catch { /* shown as it was */ }
  }

  /** Reads one job after an event about it. A job that ended stays ended whatever an older read says. */
  private async readJob(engine: string, id: string) {
    const sl = this.slices.get(engine);
    if (!sl) return;
    let job: JobResponse;
    try {
      job = await ok(this.engine(engine).GET('/api/v1/jobs/{id}', { params: { path: { id } } }));
    } catch {
      void this.refreshEngine(engine);
      return;
    }
    const known = sl.ended.get(id);
    if ((known && !ended(job)) || (sl.lost.has(id) && !ended(job))) return;
    const i = sl.jobs.findIndex(j => j.id === id);
    if (i >= 0) sl.jobs[i] = job; else sl.jobs.push(job);
    if (ended(job)) sl.ended.set(id, job);
    this.compose();
    if (ended(job) && !known) {
      this.jobEnded(engine, job);
      void this.refreshEngine(engine);
    }
  }

  /** Reads one VM's backups after a backup event. */
  private async readBackups(engine: string, vm: string) {
    const sl = this.slices.get(engine);
    const own = sl?.mine.find(v => v.name.toLowerCase() === vm.toLowerCase());
    if (!sl || !own) return;
    const parts = sl.parts.get(own.name) ?? {};
    try {
      const r = await ok(this.engine(engine).GET('/api/v1/vms/{name}/backups', { params: { path: { name: own.name } } }));
      const { backups: _b, ...problems } = parts.problems ?? {};
      sl.parts.set(own.name, { ...parts, backups: r.backups, problems });
    } catch (e) {
      sl.parts.set(own.name, { ...parts, problems: { ...parts.problems, backups: errText(e) } });
    }
    this.compose();
  }

  private jobEnded(engine: string, job: JobResponse) {
    const key = jobKey(engine, job.id);
    if (!ended(job)) return;
    const fallback: JobKind = job.kind === 'create-vm' ? 'create' : job.kind === 'reinstall' ? 'reinstall' : job.kind === 'restore' ? 'restore' : job.kind === 'update-agents' ? 'update' : job.kind === 'move-storage' ? 'move' : 'reprovision';
    const verb = { reprovision: 'Reprovisioned', reinstall: 'Reinstalled', update: 'Updated', restore: 'Restored', create: 'Created', move: 'Moved' }[this.started.get(key)?.kind ?? fallback];
    if (job.state === 'succeeded' && job.vmName) this.note(`${verb} ${job.vmName}`);
  }

  private onPairing(p: Loose | null) {
    const fr = this.s.firstRun;
    if (!fr || !p) return;
    if (p.state === 'done') { this.emit({ firstRun: null }); void this.load(); return; }
    if (p.state === 'failed') this.emit({ firstRun: { ...fr, step: 'start', pairing: null, busy: false, problem: typeof p.problem === 'string' ? p.problem : 'The pairing did not complete' } });
  }

  /* --- jobs --- */

  /** Follows a job this UI started; its progress and end arrive as events. */
  private async track(engine: string, jobId: string | null | undefined, as?: Started) {
    if (!jobId) return;
    if (as) this.started.set(jobKey(engine, jobId), as);
    await this.readJob(engine, jobId);
  }

  /** A provision job; the first one of a VM sends the engine's defaults as its settings. */
  private provision(engine: string, name: string, as?: Started) {
    return this.vmJob(engine, name, 'provision', {}, as);
  }

  /** A provision or reinstall job of a primary, through the agent, which adds this device's git clone credentials.
      Without stored settings (the first job) the engine's defaults go along. The VM shows it working at once: the
      agent gathers the credentials before the engine answers. */
  private async vmJob(engine: string, name: string, kind: 'provision' | 'reinstall', extra: Loose, as?: Started) {
    const path = { params: { path: { engine, vm: name } } };
    const post = (desired?: object) => ok(this.agent.POST('/api/engines/{engine}/vms/{vm}/jobs', { ...path, body: { kind, requestId: crypto.randomUUID(), ...extra, ...(desired ? { desired } : {}) } as never }));
    await this.whileStarting(engine, name, as?.kind ?? (kind === 'reinstall' ? 'reinstall' : 'reprovision'), () => this.run(async () => {
      let r;
      try { r = await post(); } catch (e) {
        if (!(e instanceof ApiError) || e.code !== 'desired-state-missing') throw e;
        r = await post({ projects: [], settings: {} });
      }
      await this.track(engine, r.jobId, as);
    }));
  }

  /** Shows the VM working from the click until the start answered (and its job is read) or failed. */
  private async whileStarting<T>(engine: string, vm: string, kind: JobKind, work: () => Promise<T>): Promise<T> {
    const key = vmKey(engine, vm.toLowerCase());
    this.starting.set(key, kind);
    this.compose();
    try {
      return await work();
    } finally {
      this.starting.delete(key);
      this.compose();
    }
  }

  /** A vault request (or a file) that ended elsewhere leaves the screen; a read under way does not bring it back. */
  private ended(key: string) {
    this.answeredKeys.add(key);
    if (this.s.vaultRequests.some(r => r.id === key)) this.emit({ vaultRequests: this.s.vaultRequests.filter(r => r.id !== key) });
    if (this.s.vaultFiles.some(f => f.id === key)) this.emit({ vaultFiles: this.s.vaultFiles.filter(f => f.id !== key) });
  }

  /** T3 Code, VS Code or an SSH terminal on this device, through the agent; T3 Code on one thread where the desktop app can. */
  open(vmId: string, what: Open, thread?: T3Thread) {
    const ref = this.vmRef(vmId);
    if (!ref) return;
    const path = { params: { path: { engine: ref.engine, vm: ref.name } } };
    if (what === 't3' && thread) {
      void this.run(async () => {
        const r = await ok(this.agent.POST('/api/connections/{engine}/{vm}/open', { ...path, body: { what, environmentId: thread.environmentId, threadId: thread.threadId } }));
        this.note(r.threadOpened ? 'T3 Code opens on the repair thread' : `T3 Code opens; the repair is the thread ${thread.title ? `"${thread.title}"` : 'Construct repair'}`);
      });
      return;
    }
    void this.run(() => ok(this.agent.POST('/api/connections/{engine}/{vm}/open', { ...path, body: { what } })),
      `${{ t3: 'T3 Code', vscode: 'VS Code', ssh: 'SSH' }[what]} opens`);
  }

  /** A one-time pairing link for T3 Code on another machine; the caller copies it. */
  async t3Link(vmId: string): Promise<string> {
    const ref = this.vmRef(vmId);
    if (!ref) throw new Error('No such VM');
    return (await ok(this.agent.POST('/api/connections/{engine}/{vm}/t3-pairing', { params: { path: { engine: ref.engine, vm: ref.name } } }))).pairUrl;
  }

  /** A forward's link in the browser. */
  openForward(vmId: string, port: number) {
    const f = this.vmRef(vmId)?.vm.forwards.find(x => x.port === port);
    if (!f?.url) return;
    const url = /^https?:\/\//.test(f.url) ? f.url : `http://${f.url}`;
    openExternal(window, url);
  }
  /** The VM's (or one of its child VMs') browser console, through the agent: it checks the console gateway on the
      primary VM (installed on first use, which can take a minute), mints a fresh viewer link there and opens it. */
  openConsole(vmId: string, child?: string) {
    const ref = this.vmRef(vmId);
    if (!ref) return;
    const who = child ?? ref.name;
    this.note(`Opening the console of ${who}; the first time can take a minute`);
    // 204: the link carries a reusable ticket, so the agent opens it and never hands it back.
    void this.run(() => ok(this.agent.POST('/api/connections/{engine}/{vm}/console', { params: { path: { engine: ref.engine, vm: ref.name } }, body: { child: child ?? null } })),
      `Console of ${who} opened in the browser`);
  }

  /** A child VM of one of the user's primaries; the engine refuses one the user does not own. */
  deleteChild(vmId: string, child: string) {
    const ref = this.vmRef(vmId);
    if (!ref) return;
    void this.run(() => this.deleteNamed(this.engine(ref.engine), child, new Set()), `Deleting ${child}`, ref.engine);
  }

  /** The user's own VM; its child VMs go with it, as the engine lists them (the page named them before asking). */
  deleteVm(vmId: string) {
    const ref = this.vmRef(vmId);
    if (!ref) return;
    const kids = new Set(ref.vm.children.map(c => c.name));
    void this.run(() => this.deleteNamed(this.engine(ref.engine), ref.name, kids), `Deleting ${ref.name}`, ref.engine);
  }

  /** `DELETE /vms/{name}`. A primary with children answers with its own list and a token: the delete goes ahead
      only when that list is the one the user confirmed (`kids`). */
  private async deleteNamed(c: EngineClient, name: string, kids: Set<string>) {
    const path = { params: { path: { name } } };
    try { await ok(c.DELETE('/api/v1/vms/{name}', path)); } catch (e) {
      if (!(e instanceof ApiError) || e.code !== 'cascade-confirmation-required' || typeof e.body?.cascadeToken !== 'string') throw e;
      const listed = (Array.isArray(e.body.children) ? e.body.children : []) as unknown[];
      const names = listed.map(x => (typeof x === 'string' ? x : String((x as Loose)?.name ?? (x as Loose)?.vmName ?? '')));
      if (names.length !== kids.size || names.some(n => !kids.has(n))) throw new Error(`The child VMs of ${name} changed; look again`);
      await ok(c.DELETE('/api/v1/vms/{name}', { ...path, body: { cascade: { token: e.body.cascadeToken } } } as never));
    }
  }

  /** The VM's token usage in each window (`GET /vms/{name}/usage`); a window that cannot be read is left out. */
  async vmUsage(vmId: string): Promise<VmUsage> {
    const ref = this.vmRef(vmId);
    if (!ref) throw new Error('No such VM');
    const c = this.engine(ref.engine);
    let problem: unknown = null;
    const read = (window: 'today' | 'month' | 'all') =>
      ok(c.GET('/api/v1/vms/{name}/usage', { params: { path: { name: ref.name }, query: { window } } })).catch((e: unknown) => { problem = e; return null; });
    const [today, month, all] = await Promise.all([read('today'), read('month'), read('all')]);
    if (!today && !month && !all) throw new Error(problem ? errText(problem) : 'The usage could not be read');
    return toVmUsage({ today, month, all });
  }

  /** The usage of every window as a JSON file, as the engine reported it. Said saved only once it is: a closed save
      dialog says nothing, a failed save its reason. */
  exportVmUsage(vmId: string) {
    const ref = this.vmRef(vmId);
    if (!ref) return;
    void this.run(async () => {
      const u = await this.vmUsage(vmId);
      const host = this.s.hosts.find(h => h.id === ref.engine)?.name ?? ref.engine;
      const r = await this.saveText(`${ref.name}-token-usage.json`, JSON.stringify({ vm: ref.name, host, exportedAt: new Date().toISOString(), windows: u.raw }, null, 2),
        { label: 'JSON file', extension: 'json', type: 'application/json' });
      if (r.saved) this.note(r.path ? `Usage saved to ${r.path}` : 'Usage download requested');
    });
  }

  /** A text file the user saves (an export): the agent's save dialog on this device. Only a plain browser tab whose agent
      has no dialog (501) downloads it itself; the desktop shell's WebView2 drops downloads, so there the failure stands. */
  private async saveText(fileName: string, content: string, kind: { label: string; extension: string; type: string }): Promise<{ saved: boolean; path: string | null }> {
    try {
      const r = await ok(this.agent.POST('/api/device/save-file', { body: { fileName, content, filterLabel: kind.label, extension: kind.extension } }));
      return { saved: r.saved, path: r.path ?? null };
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 501) || !browserCanDownload(globalThis as { chrome?: { webview?: unknown } })) throw e;
      downloadFile(fileName, content, kind.type);
      return { saved: true, path: null };
    }
  }
  setVmPassword(..._: unknown[]) { this.note(NA); }

  power(vmId: string, on: boolean) {
    const ref = this.vmRef(vmId);
    if (!ref) return;
    const until = Date.now() + 120000;
    this.transit.set(vmId, { power: on ? 'starting' : 'stopping', until });
    // Shutting down the primary VM via its power button also shuts down its non-shared running child VMs.
    const cascade = on ? [] : ref.vm.children.filter(c => !c.shared && (c.power === 'on' || c.power === 'starting'));
    for (const c of cascade) this.transit.set(`child:${ref.engine}/${c.name.toLowerCase()}`, { power: 'stopping', until });
    this.compose();
    const client = this.engine(ref.engine);
    const primary = this.run(async () => {
      const r = await ok(client.POST('/api/v1/vms/{name}/lifecycle', { params: { path: { name: ref.name } }, body: { action: on ? 'start' : 'shutdown' } as never }));
      void r;
    }, undefined, cascade.length ? undefined : ref.engine).then(okay => { if (!okay) { this.transit.delete(vmId); this.compose(); } });
    if (!cascade.length) return;
    const kids = cascade.map(c => {
      const ck = `child:${ref.engine}/${c.name.toLowerCase()}`;
      return this.run(
        () => ok(client.POST('/api/v1/vms/{name}/lifecycle', { params: { path: { name: c.name } }, body: { action: 'shutdown' } as never })),
      ).then(okay => { if (!okay) { this.transit.delete(ck); this.compose(); } });
    });
    void Promise.all([primary, ...kids]).finally(() => { void this.refreshEngine(ref.engine); });
  }

  childPower(vmId: string, child: string, on: boolean) {
    const ref = this.vmRef(vmId);
    if (!ref) return;
    const key = `child:${ref.engine}/${child.toLowerCase()}`;
    this.transit.set(key, { power: on ? 'starting' : 'stopping', until: Date.now() + 120000 });
    this.compose();
    void this.run(async () => {
      await ok(this.engine(ref.engine).POST('/api/v1/vms/{name}/lifecycle', {
        params: { path: { name: child } },
        body: { action: on ? 'start' : 'shutdown', ...(on ? { lifetime: '12h' } : {}) } as never,
      }));
    }, on ? `Starting ${child}` : `Shutting down ${child}`, ref.engine).then(okay => {
      if (!okay) { this.transit.delete(key); this.compose(); }
    });
  }

  restart(vmId: string) {
    const ref = this.vmRef(vmId);
    if (!ref) return;
    void this.run(() => ok(this.engine(ref.engine).POST('/api/v1/vms/{name}/lifecycle', { params: { path: { name: ref.name } }, body: { action: 'restart' } as never })), `Restarting ${ref.name}`, ref.engine);
  }

  reprovision(vmId: string) {
    const ref = this.vmRef(vmId);
    if (ref) void this.provision(ref.engine, ref.name);
  }

  /** The screen asked in place first: Wipe, with the fresh-image switch. */
  /** The agent adds the stored backup's key for `existing`; `save` is the engine's default and is not sent. */
  reinstall(vmId: string, freshImage: boolean, backup: ReinstallBackup = { mode: 'save' }) {
    const ref = this.vmRef(vmId);
    if (!ref) return;
    if (backup.mode === 'existing' && !ref.vm.backups.some(b => b.id === backup.backupId)) { this.note('That backup is gone; choose another'); return; }
    const extra: Loose = { freshImage };
    if (backup.mode !== 'save') extra.backupMode = backup.mode;
    if (backup.mode === 'existing') extra.backupId = backup.backupId;
    void this.vmJob(ref.engine, ref.name, 'reinstall', extra, { kind: 'reinstall', freshImage, ...(backup.mode === 'existing' ? { backupId: backup.backupId } : {}) });
  }

  /** The agent's "update everything": each host the user administers, then the user's VMs on each host, then this
      device, each through its own updater; the parts and their state arrive with the `update` event. */
  updateEverything() {
    void this.run(async () => {
      const r = await ok(this.agent.POST('/api/update/everything'));
      this.emit({ everything: toEverything(r) });
    }, 'Updating everything');
  }

  updateVm(vmId: string) {
    const ref = this.vmRef(vmId);
    if (!ref) return;
    void this.run(async () => {
      const r = await ok(this.engine(ref.engine).POST('/api/v1/vms/{name}/update', { params: { path: { name: ref.name } } }));
      if (r.jobId) await this.track(ref.engine, r.jobId, { kind: 'update', from: ref.vm.version, to: ref.vm.updateTo ?? undefined });
      else this.note(`Updating ${this.s.hosts.find(h => h.id === ref.engine)?.name ?? 'the host'} first`);
    }, undefined, ref.engine);
  }

  stopJob(key: string) {
    const [engine, id] = splitJobKey(key);
    void this.run(() => ok(this.engine(engine).POST('/api/v1/jobs/{id}/cancel', { params: { path: { id } } })), 'Stopping', engine);
  }

  /** A failed provision or reinstall through the engine's retry route (by the agent, with clone credentials); a restore needs its backup's key again,
      so it starts once more through the agent's restore route; a failed create provisions the VM it left. */
  retryJob(key: string) {
    const job = this.s.jobs.find(j => j.id === key);
    const ref = job && this.vmRef(job.vmId);
    if (!job || !ref) return;
    const [engine, id] = splitJobKey(key);
    if (engine !== ref.engine) return;
    const raw = this.slices.get(engine)?.jobs.find(j => j.id === id);
    if (!raw) return;
    if (raw.kind === 'restore') {
      const result = raw.result as Loose | null;
      const backupId = this.started.get(key)?.backupId ?? (typeof result?.backupId === 'string' ? result.backupId : null);
      if (!backupId) { this.note('This restore does not name its backup; start it again from Backups'); return; }
      void this.restore(ref.engine, ref.name, backupId);
      return;
    }
    if (raw.kind === 'create-vm') { void this.provision(ref.engine, ref.name); return; }
    if (raw.kind === 'update-agents') {
      const result = raw.result as Loose | null;
      const list = this.started.get(key)?.agents ?? (Array.isArray(result?.agents) ? result.agents.filter((x): x is string => typeof x === 'string') : null);
      if (!list || list.length === 0) { this.note('Select the coding agent to update again'); return; }
      void this.startAgentUpdate(ref.engine, ref.name, list);
      return;
    }
    const st = this.started.get(key);
    void this.whileStarting(engine, ref.name, st?.kind ?? job.kind, () => this.run(async () => {
      const r = await ok(this.agent.POST('/api/engines/{engine}/jobs/{id}/retry', { params: { path: { engine, id } }, body: {} as never }));
      await this.track(engine, r.jobId, st ? { ...st, backupId: undefined } : undefined);
    }, undefined, engine));
  }

  /** Put away here and on every other surface of this device: the agent keeps it and tells them. */
  dismissJob(key: string) {
    this.dismissed.add(key);
    this.compose();
    void this.agent.POST('/api/notices/dismissed', { body: { key } }).catch(() => { /* hidden here; the others keep it */ });
  }

  saveSettings(vmId: string, patch: SettingsPatch, when?: 'now' | 'later') {
    const ref = this.vmRef(vmId);
    if (!ref) return;
    const c = this.engine(ref.engine);
    const path = { params: { path: { name: ref.name } } };
    if (patch.disk?.ubuntu !== undefined) { this.note('The host sets the Ubuntu release (24.04 LTS)'); return; }
    if (patch.hw?.startWithHost !== undefined) { this.note('A VM starts with its host when its idle policy keeps it running'); return; }
    if (patch.disk?.diskGb !== undefined) {
      const diskGb = patch.disk.diskGb;
      void this.run(async () => {
        const r = await ok(c.PUT('/api/v1/vms/{name}/disk', { ...path, body: { diskGb } }));
        this.setParts(ref.engine, ref.name, { disk: r });
        this.note(r.pending ? `Saved; the next reinstall builds a ${r.desired} GB disk` : `Saved; the disk stays ${r.current} GB`);
      }, undefined, ref.engine);
      return;
    }
    if (patch.hw?.checkpoints !== undefined) {
      const automaticCheckpoints = patch.hw.checkpoints;
      void this.run(async () => {
        const r = await ok(c.PUT('/api/v1/vms/{name}/boot', { ...path, body: { automaticCheckpoints } }));
        this.setParts(ref.engine, ref.name, { boot: r });
      }, automaticCheckpoints ? 'Automatic checkpoints on' : 'Automatic checkpoints off', ref.engine);
      return;
    }
    if (patch.services?.t3ProxyUrl !== undefined) {
      const proxy = normalizeProxyUrl(patch.services.t3ProxyUrl);
      if (proxy === null) { this.note(PROXY_URL_ERROR); return; }
      // Written into the running VM at once by the engine; a VM that is off gets it at its next reprovision.
      void this.run(async () => {
        // Always written into the VM, even when unchanged: the user asked for it (a clear, or a retry of a failed write).
        const r = await this.changeDesired(ref.engine, ref.name, settingsFields({ services: { t3ProxyUrl: patch.services!.t3ProxyUrl } }), undefined, undefined, true);
        const cleared = proxy === '';
        this.note(r.t3CodeProxyUrlApplied === false ? `Saved; ${ref.name} gets it at its next reprovision (the VM is off or did not answer)`
          : cleared ? 'Removed; new pairing links use the VM\'s own address' : 'Saved; new pairing links use it');
      }, undefined, ref.engine);
      return;
    }
    if (patch.services || patch.identity || patch.agents || patch.swap) {
      // Stored for the next reprovision; the VM itself stays as it is until then (7.5).
      const agents = patch.agents && ((cur: string[]) => agentList({ ...agentSwitches(cur), ...patch.agents }));
      void this.run(() => this.changeDesired(ref.engine, ref.name, settingsFields(patch), undefined, agents), 'Saved, applies at the next reprovision', ref.engine);
      return;
    }
    if (patch.idle) {
      const idlePatch = patch.idle;
      void this.run(async () => {
        const cur = ref.vm.settings.idle;
        const then = idlePatch.then ?? cur.then;
        const action = then === 'never' ? 'off' : then;
        let timeoutMinutes = idlePatch.afterMin ?? cur.afterMin;
        if (action === 'off') {
          timeoutMinutes = 0;
        } else if (timeoutMinutes < 1) {
          timeoutMinutes = cur.maxMin && cur.maxMin > 0 ? Math.min(60, cur.maxMin) : 60;
        }
        const r = await ok(c.PUT('/api/v1/vms/{name}/idle-policy', { ...path, body: { timeoutMinutes, action } }));
        try {
          const boot = await ok(c.GET('/api/v1/vms/{name}/boot', path));
          this.setParts(ref.engine, ref.name, { boot });
        } catch { /* older engine without /boot */ }
        this.note(r.clamped
          ? `Saved as ${r.timeoutMinutes} min (${r.action === 'off' ? 'Never' : r.action}) — limited by idle policy`
          : 'Saved');
      }, undefined, ref.engine);
      return;
    }
    void this.run(async () => {
      if (patch.hw?.memGb !== undefined) await ok(c.PUT('/api/v1/vms/{name}/memory', { ...path, body: { ramGb: patch.hw.memGb } }));
      if (patch.hw?.cpus !== undefined) await ok(c.PUT('/api/v1/vms/{name}/cpu', { ...path, body: { cpus: patch.hw.cpus } }));
      if (patch.hw && when === 'now') await ok(c.POST('/api/v1/vms/{name}/lifecycle', { ...path, body: { action: 'restart' } as never }));
    }, patch.hw
      ? (when === 'now'
        ? `Restarting ${ref.name}`
        : ref.vm.saved
          ? 'Saved; applies once the VM is powered off (a saved VM keeps its RAM until its saved state is discarded)'
          : 'Saved, applies at the next restart')
      : 'Saved', ref.engine);
  }

  /** Replaces some of a VM's parts as the engine just answered them, and shows the change. */
  private setParts(engine: string, name: string, change: Partial<VmParts>) {
    const sl = this.slices.get(engine);
    if (!sl) return;
    const key = [...sl.parts.keys()].find(k => k.toLowerCase() === name.toLowerCase()) ?? name;
    sl.parts.set(key, { ...(sl.parts.get(key) ?? {}), ...change });
    this.compose();
  }

  /** Reads the VM's desired state from its engine, changes the named fields (and the projects), and stores it whole,
      so fields this page does not show are kept as the engine holds them. */
  /** `applyProxy`: the user submitted the T3 Code proxy address now, so the engine writes it into the running VM even
      when it equals the stored one (a clear of the guest's own address, a retry of a write that failed). */
  private changeDesired(engine: string, name: string, fields: Partial<ProvisionSettings>, projects?: (current: string[]) => string[],
    agents?: (current: string[]) => string[], applyProxy = false): Promise<DesiredResponse> {
    // One save per VM at a time: each reads what the one before it stored, so neither drops the other's change.
    const key = vmKey(engine, name.toLowerCase());
    const next = (this.desiredSaves.get(key) ?? Promise.resolve()).catch(() => {}).then(() => this.storeDesired(engine, name, fields, projects, agents, applyProxy));
    this.desiredSaves.set(key, next);
    return next;
  }

  private async storeDesired(engine: string, name: string, fields: Partial<ProvisionSettings>, projects?: (current: string[]) => string[],
    agents?: (current: string[]) => string[], applyProxy = false) {
    const c = this.engine(engine);
    const path = { params: { path: { name } } };
    const now = await ok(c.GET('/api/v1/vms/{name}/desired', path));
    const next = withDesired(now.desired, fields, projects?.(now.desired?.projects ?? []), agents?.(codingAgents(now.desired)));
    return await ok(c.PUT('/api/v1/vms/{name}/desired', { params: { path: { name }, ...(applyProxy ? { query: { applyT3CodeProxyUrl: true } } : {}) }, body: next }));
  }

  /** Updates one coding agent (`agent` = tool id), or every coding agent that is behind when omitted,
      in a dedicated job without reprovisioning the VM. */
  updateAgents(vmId: string, agent?: string) {
    const ref = this.vmRef(vmId);
    if (!ref) return;
    void this.startAgentUpdate(ref.engine, ref.name, agent ? [agent] : undefined);
  }

  private async startAgentUpdate(engine: string, name: string, agents?: string[]) {
    const c = this.engine(engine);
    await this.whileStarting(engine, name, 'update', () => this.run(async () => {
      try {
        const r = agents?.length === 1
          ? await ok(c.POST('/api/v1/vms/{name}/agents/{agent}/update', { params: { path: { name, agent: agents[0] } } }))
          : await ok(c.POST('/api/v1/vms/{name}/agents/update', { params: { path: { name } }, body: agents ? { agents } : {} }));
        await this.track(engine, r.jobId, { kind: 'update', agents });
      } catch (e) {
        if (e instanceof ApiError && e.status === 404) {
          this.note('This host needs an update before single-agent updates are available; use Reprovision for now');
          return;
        }
        throw e;
      }
    }));
  }

  /** A profile switched on or off for one VM: part of its desired state, applied at the next reprovision. */
  setProjectOn(vmId: string, project: string, on: boolean) {
    const ref = this.vmRef(vmId);
    if (!ref) return;
    void this.run(() => this.changeDesired(ref.engine, ref.name, {}, cur => {
      const rest = cur.filter(p => p !== project);
      return on ? [...rest, project] : rest;
    }), on ? `${project} on ${ref.name} at the next reprovision` : `${project} off ${ref.name} at the next reprovision`, ref.engine);
  }

  /** Through the device route, with the revision the editor read: the engine merges a newer one per field or
      opens a conflict for an agent; it never overwrites it. */
  async saveProfile(name: string, doc: Record<string, unknown>, revision: number | undefined): Promise<ProfileSave> {
    const engine = this.profileEngine();
    if (!engine) return { ok: false, changed: false, text: 'No host to save it on' };
    try {
      const r = await ok(this.engine(engine).PUT('/api/v1/profiles/{profile}', { params: { path: { profile: name } }, body: { profile: doc as never, baseRevision: revision ?? null } }));
      await this.loadProfiles();
      if (r.status === 'conflict') return { ok: false, changed: true, text: `${name} changed meanwhile; an agent is resolving this` };
      return { ok: true, text: r.status === 'queued' ? 'Saved; it reaches the store when the store answers' : 'Saved' };
    } catch (e) {
      if (e instanceof ApiError && e.status === 409 && e.code === 'refused-by-store') {
        await this.loadProfiles();
        return { ok: false, changed: true, text: `${name} changed meanwhile; this is the current version` };
      }
      return { ok: false, changed: false, text: errText(e) };
    }
  }

  addProject(name: string) {
    const n = name.trim();
    if (!n) return;
    if (this.s.projects.some(p => p.name === n)) { this.note(`${n} exists already`); return; }
    void this.saveProfile(n, { name: n }, undefined).then(r => this.note(r.ok ? `Added ${n}` : r.text));
  }

  /** Deletes the profile at the revision this device read; the engine refuses it when it changed meanwhile. */
  deleteProfile(name: string) {
    const engine = this.profileEngine();
    if (!engine) { this.note('No host to delete it on'); return; }
    const revision = this.s.projects.find(p => p.name === name)?.revision;
    void this.run(async () => {
      try {
        const r = await ok(this.engine(engine).DELETE('/api/v1/profiles/{profile}', { params: { path: { profile: name }, query: revision === undefined ? {} : { baseRevision: revision } } }));
        if (r.status === 'conflict') throw new Error(`${name} changed meanwhile; an agent is resolving this`);
      } catch (e) {
        if (e instanceof ApiError && e.status === 409 && e.code === 'refused-by-store') throw new Error(`${name} changed meanwhile; look at it again`);
        throw e;
      } finally {
        await this.loadProfiles();
      }
    }, `Deleted ${name}`);
  }

  /** Through the agent: every host in the store syncs at once, VMs on other hosts are synced by this device, the
      upstream config repos are refreshed. Profiles, conflicts and the upstream view are read again either way. */
  syncProjects() {
    if (this.s.syncing) return;
    this.emit({ syncing: true });
    void this.run(async () => {
      try {
        const r = await ok(this.agent.POST('/api/profiles/sync'));
        const open = r.conflicts ? `; ${r.conflicts} conflict${r.conflicts === 1 ? '' : 's'} open` : '';
        const more = r.errors.length > 1 ? ` (and ${r.errors.length - 1} more)` : '';
        this.note(r.errors.length ? `Synced profiles${open}; ${r.errors[0]}${more}` : `Synced profiles${open}`);
      } catch (e) {
        throw new Error(`Sync failed: ${errText(e)}`);
      } finally {
        try {
          await Promise.all([this.loadProfiles(), this.loadUpstream(), this.loadDispatches()]);
        } finally {
          this.emit({ syncing: false });
        }
      }
    });
  }

  /** Starts the agent of a running primary VM on the conflict: the one given, else the one the device picks. */
  dispatchConflict(id: string, vmId?: string) {
    const ref = vmId ? this.vmRef(vmId) : null;
    void this.run(async () => {
      const st = await ok(this.agent.POST('/api/profiles/conflicts/{id}/dispatch', {
        params: { path: { id } }, body: ref ? { engineId: ref.engine, vmName: ref.name } : {},
      }));
      this.dispatches = [...this.dispatches.filter(d => d.id !== st.id), st];
      this.emit({ conflicts: this.conflictView() });
    }, undefined);
  }

  /** Resolves at the store's engine with the profile, or (null) in favour of the deletion; profiles and the upstream view
      are read again, a tracked file in conflict is checked again. */
  async resolveConflict(id: string, profile: Record<string, unknown> | null): Promise<ProfileSave> {
    const engine = this.profileEngine();
    if (!engine) return { ok: false, changed: false, text: 'No host to resolve it on' };
    const name = this.openConflicts.find(c => c.id === id)?.profile;
    try {
      const body = profile === null ? { profile: null, delete: true } : { profile: profile as never };
      const r = await ok(this.engine(engine).POST('/api/v1/profile-conflicts/{id}/resolve', { params: { path: { id } }, body }));
      await Promise.all([this.loadProfiles(), this.loadUpstream()]);
      if (name && this.s.upstream?.repos.some(repo => repo.files.some(f => f.profile === name && (f.state === 'conflict' || f.state === 'waiting')))) this.refreshUpstream();
      if (r.status === 'recomputed') return { ok: false, changed: true, text: `${name ?? 'The profile'} changed meanwhile; it is in conflict again` };
      return { ok: true, text: r.status === 'closed' ? 'Already resolved elsewhere' : profile === null ? `Resolved: ${name ?? 'the profile'} is deleted` : 'Resolved' };
    } catch (e) {
      return { ok: false, changed: false, text: errText(e) };
    }
  }

  refreshUpstream() {
    if (this.s.upstream?.running) return;
    if (this.s.upstream) this.emit({ upstream: { ...this.s.upstream, running: true } });
    void this.run(async () => this.showUpstream(await ok(this.agent.POST('/api/upstream/refresh'))));
  }

  async pushUpstream(id: string, profiles?: string[], message?: string): Promise<UpstreamPushResult> {
    const body = { ...(profiles?.length ? { profiles } : {}), ...(message?.trim() ? { message: message.trim() } : {}) };
    const r = await ok(this.agent.POST('/api/upstream/repos/{id}/push', { params: { path: { id } }, body }));
    this.showUpstream(r.view);
    const pushed = r.results.filter(x => x.state === 'pushed').length;
    this.note(r.commit ? `Pushed ${pushed} profile${pushed === 1 ? '' : 's'} to ${r.branch}` : 'Nothing to push; upstream has these versions');
    return { branch: r.branch, commit: r.commit ?? null, results: r.results.map(x => ({ profile: x.profile, path: x.path, state: x.state, message: x.message ?? null })) };
  }

  async addUpstreamRepo(url: string, ref?: string): Promise<UpstreamRepoFiles> {
    try {
      const r = await ok(this.agent.POST('/api/upstream/repos', { body: { url, ref: ref ?? null } }));
      await this.loadUpstream();
      return {
        id: r.id, url: r.url, ref: r.ref ?? null, commit: r.commit,
        files: r.files.map(f => ({ path: f.path, name: f.name, tracked: f.tracked, trackedAs: f.trackedAs ?? null, existsLocally: f.existsLocally, valid: f.valid, error: f.error ?? null })),
      };
    } catch (e) {
      throw new Error(errText(e));
    }
  }

  async listUpstreamFiles(id: string): Promise<UpstreamRepoFiles> {
    try {
      const r = await ok(this.agent.GET('/api/upstream/repos/{id}/files', { params: { path: { id } } }));
      return {
        id: r.id, url: r.url, ref: r.ref ?? null, commit: r.commit,
        files: r.files.map(f => ({ path: f.path, name: f.name, tracked: f.tracked, trackedAs: f.trackedAs ?? null, existsLocally: f.existsLocally, valid: f.valid, error: f.error ?? null })),
      };
    } catch (e) {
      throw new Error(errText(e));
    }
  }

  async importUpstreamFiles(id: string, files: { path: string; as?: string }[]): Promise<UpstreamImportResult> {
    try {
      const r = await ok(this.agent.POST('/api/upstream/repos/{id}/import', {
        params: { path: { id } },
        body: { files: files.map(f => ({ path: f.path, as: f.as ?? null })) },
      }));
      this.showUpstream(r.view);
      await this.loadProfiles();
      const imported = r.results.filter(x => x.state === 'merged' || x.state === 'up-to-date').length;
      if (imported > 0) this.note(`Imported ${imported} ${imported === 1 ? 'profile' : 'profiles'}`);
      return {
        id: r.id, url: r.url, commit: r.commit,
        results: r.results.map(x => ({ profile: x.profile, path: x.path, state: x.state, message: x.message ?? null })),
      };
    } catch (e) {
      throw new Error(errText(e));
    }
  }

  async removeUpstreamRepo(id: string): Promise<void> {
    try {
      await ok(this.agent.DELETE('/api/upstream/repos/{id}', { params: { path: { id } } }));
      await this.loadUpstream();
      this.note('Repository unlinked');
    } catch (e) {
      throw new Error(errText(e));
    }
  }

  closeForward(vmId: string, forwardId: string) {
    const ref = this.vmRef(vmId);
    if (!ref || !ref.vm.forwards.some(f => f.id === forwardId && f.closable)) return;
    void this.run(() => ok(this.agent.DELETE('/api/connections/{engine}/{vm}/forwards/{id}', { params: { path: { engine: ref.engine, vm: ref.name, id: forwardId } } })), 'Closed')
      .then(() => this.loadConnections());
  }

  /** The microphone and the share through this device's agent; VS Code web has no route. */
  setSharing(vmId: string, key: keyof Vm['sharing'], on: boolean) {
    const ref = this.vmRef(vmId);
    if (!ref) return;
    const path = { params: { path: { engine: ref.engine, vm: ref.name } } };
    if (key === 'mic') void this.run(() => ok(this.agent.PUT('/api/connections/{engine}/{vm}/mic', { ...path, body: { on } }))).then(() => this.loadConnections());
    else if (key === 'smb') void this.run(() => ok(on ? this.agent.POST('/api/connections/{engine}/{vm}/share', path) : this.agent.DELETE('/api/connections/{engine}/{vm}/share', path)))
      .then(() => this.loadConnections());
    else if (key === 'vscodeWeb') void this.run(async () => {
      // Kept in the desired state and switched in the running VM at once; a VM that is off gets it at its next start.
      const r = await ok(this.engine(ref.engine).PUT('/api/v1/vms/{name}/vscode-web', { params: { path: { name: ref.name } }, body: { on } }));
      const parts = this.slices.get(ref.engine)?.parts.get(ref.name);
      const desired = parts?.desired;
      this.setParts(ref.engine, ref.name, {
        vscodeWeb: r,
        ...(desired?.desired ? { desired: { ...desired, desired: { ...desired.desired, settings: { ...desired.desired.settings, vsCodeServeWeb: on ? 'true' : 'false' } } } } : {}),
      });
      this.note(r.applied ? (on ? `VS Code web runs on :${r.port}` : 'VS Code web stopped') : vscodeWebNote(r.problem, ref.name));
    }, undefined, ref.engine);
  }

  /** The VM's `Host` alias in this device's SSH config: written again, or removed. */
  setSshAlias(vmId: string, on: boolean) {
    const ref = this.vmRef(vmId);
    if (!ref) return;
    const path = { params: { path: { engine: ref.engine, vm: ref.name } } };
    void this.run(() => ok(on ? this.agent.PUT('/api/connections/{engine}/{vm}/ssh-config', path) : this.agent.DELETE('/api/connections/{engine}/{vm}/ssh-config', path)),
      on ? 'Alias written' : 'Alias removed').then(() => this.loadConnections());
  }

  backupNow(vmId: string) {
    const ref = this.vmRef(vmId);
    if (!ref) return;
    void this.run(() => ok(this.engine(ref.engine).POST('/api/v1/vms/{name}/backups/request', { params: { path: { name: ref.name } }, body: { trigger: 'manual' } })),
      'Backup requested; the VM sends it at its next check-in', ref.engine);
  }

  /** The screen asked in place first. The agent opens the backup's key with the account's key and starts the restore. */
  restoreBackup(vmId: string, backupId: string) {
    const ref = this.vmRef(vmId);
    if (!ref || !ref.vm.backups.some(b => b.id === backupId)) return;
    void this.restore(ref.engine, ref.name, backupId);
  }

  private restore(engine: string, vm: string, backupId: string) {
    return this.whileStarting(engine, vm, 'restore', () => this.run(async () => {
      const r = await ok(this.agent.POST('/api/engines/{engine}/vms/{vm}/backups/{backup}/restore', {
        params: { path: { engine, vm, backup: backupId } }, body: { requestId: crypto.randomUUID() },
      }));
      await this.track(engine, r.jobId, { kind: 'restore', backupId });
    }, undefined, engine));
  }

  /** The agent asks where (its save dialog) and streams the backup from the engine into the file itself. */
  saveBackupFile(vmId: string, backupId: string) {
    const ref = this.vmRef(vmId);
    if (!ref || !ref.vm.backups.some(b => b.id === backupId)) return;
    void this.run(async () => {
      const r = await ok(this.agent.POST('/api/engines/{engine}/vms/{vm}/backups/{backup}/save-file', { params: { path: { engine: ref.engine, vm: ref.name, backup: backupId } } }));
      if (r.saved) this.note(r.path ? `Backup saved to ${r.path}` : 'Backup saved');
    });
  }

  /** The agent asks which file (its open dialog), brings the backup back under its own id and starts the restore. */
  restoreBackupFile(vmId: string) {
    const ref = this.vmRef(vmId);
    if (!ref) return;
    const { engine, name } = ref;
    void this.whileStarting(engine, name, 'restore', () => this.run(async () => {
      const r = await ok(this.agent.POST('/api/engines/{engine}/vms/{vm}/backups/restore-file', { params: { path: { engine, vm: name } }, body: { requestId: crypto.randomUUID() } }));
      if (!r.started || !r.jobId) return;
      await this.track(engine, r.jobId, { kind: 'restore', backupId: r.backupId ?? undefined });
    }, undefined, engine));
  }

  deleteBackup(vmId: string, backupId: string) {
    const ref = this.vmRef(vmId);
    const b = ref?.vm.backups.find(x => x.id === backupId);
    if (!ref || !b) return;
    // The screen asked already; the protected backup is deleted only with the engine's confirm flag.
    void this.run(() => ok(this.engine(ref.engine).DELETE('/api/v1/vms/{name}/backups/{id}', {
      params: { path: { name: ref.name, id: backupId }, query: b.protected ? { confirm: true } : {} },
    })), 'Backup deleted', ref.engine);
  }

  pinBackup(vmId: string, backupId: string, pinned: boolean) {
    const ref = this.vmRef(vmId);
    if (!ref) return;
    const c = this.engine(ref.engine);
    const params = { params: { path: { name: ref.name, id: backupId } } };
    void this.run(() => ok(pinned ? c.POST('/api/v1/vms/{name}/backups/{id}/pin', params) : c.DELETE('/api/v1/vms/{name}/backups/{id}/pin', params)), undefined, ref.engine);
  }

  setBackupSchedule(vmId: string, schedule: Partial<Vm['backupSchedule']>) {
    const ref = this.vmRef(vmId);
    if (!ref) return;
    const next = { ...ref.vm.backupSchedule, ...schedule };
    void this.run(() => ok(this.engine(ref.engine).PUT('/api/v1/vms/{name}/backups/settings', {
      params: { path: { name: ref.name } }, body: { intervalHours: next.everyH, keep: next.keep } as never,
    })), 'Saved', ref.engine);
  }

  createVm(req: CreateVmRequest): string | null {
    const name = req.name.trim();
    if (!name) return null;
    const windows = req.where === 'remote' && req.signIn === 'windows';
    if (req.where === 'remote' && !windows && req.signIn !== 'token') { this.note(NA); return null; }
    // Windows sign-in only where the agent reports Windows.
    if (windows && !this.windows) { this.note(NA); return null; }
    // A create that does not start says why on the create page, where it was asked, not in a passing notice.
    this.emit({ createError: null });
    void (async () => {
      try {
        const engine = req.where === 'local' ? await this.localEngine() : await this.addEngine(req.hostAddress ?? '', windows ? null : req.token ?? null, req.pin ?? null, undefined, windows);
        // One request: the engine creates the VM with its recommended size and provisions it with these settings
        // (the coding agents chosen; nothing else chosen yet: the guest's defaults; Settings changes them later).
        const c = this.engine(engine);
        const d = await ok(c.GET('/api/v1/vm-defaults'));
        // The engine recommends nothing when no VM fits into the host's free memory.
        if (!(d.recommendedRamGb >= 1)) throw new Error(req.where === 'local' ? 'This PC has too little free memory for a VM' : 'The host has too little free memory for a VM');
        const r = await ok(this.agent.POST('/api/engines/{engine}/vms', { params: { path: { engine } }, body: { name, ramGb: d.recommendedRamGb, diskGb: d.recommendedDiskGb, desired: { projects: [], settings: { t3Code: 'true', t3CodePatched: 'true' }, codingAgents: req.agents ?? DEFAULT_AGENTS } } as never }));
        await this.refreshEngine(engine);
        await this.track(engine, r.jobId, { kind: 'create' });
      } catch (e) {
        this.emit({ createError: errText(e) });
      }
    })();
    return name;
  }

  /** The engine on this machine: one already known on loopback, else the one the agent finds there. */
  private async localEngine(): Promise<string> {
    for (const [id, sl] of this.slices) if (LOOPBACK.test(sl.view.url)) return id;
    const r = await this.agent.GET('/api/engines/local');
    if (r.response.status !== 200 || !r.data) throw new Error('No Construct engine runs on this PC');
    return this.addEngine(r.data.url, null, r.data.pin, r.data);
  }

  async probeHost(address: string): Promise<HostProbe> {
    const p = await ok(this.agent.POST('/api/engines/probe', { body: { address: address.trim() } }));
    return { url: p.url, pin: p.pin, known: !!p.known };
  }

  /** Adds an engine with the pin the user confirmed (the engine on this machine needs none: `local`), or finds
      it when known. The agent connects only to the certificate the pin names. */
  private async addEngine(address: string, token: string | null, pin: string | null, local?: { url: string; pin: string; known: string | null }, windows = false): Promise<string> {
    const p = local ?? await ok(this.agent.POST('/api/engines/probe', { body: { address } }));
    if (p.known && !token && !windows) return p.known;
    if (!pin) throw new Error('Confirm the host\'s fingerprint first');
    if (pin.toUpperCase() !== p.pin.toUpperCase()) throw new Error('The host now presents a different certificate than the one you confirmed');
    const added = await ok(this.agent.POST('/api/engines', { body: { address: p.url, pin, userToken: windows ? null : token, windowsSignIn: windows && this.windows } }));
    if (!this.slices.has(added.id)) this.slices.set(added.id, newSlice(added));
    return added.id;
  }

  /* --- key vault: the agent seals and opens; a value passes through here only on its way, never into the state --- */

  /** Takes a request off the screen at once; it is answered at the engine that holds it. */
  private answer(key: string): { engine: string; id: string; r: VaultRequest } | null {
    const r = this.s.vaultRequests.find(x => x.id === key);
    if (!r) return null;
    this.answeredKeys.add(key);
    this.emit({ vaultRequests: this.s.vaultRequests.filter(x => x.id !== key) });
    const [engine, id] = splitRequestKey(key);
    return { engine, id, r };
  }

  /** `ttlSeconds`: the span the user picked; without it the engine keeps the span the VM asked for. */
  answerLease(key: string, allow: boolean, ttlSeconds?: number) {
    const a = this.answer(key);
    if (!a) return;
    const ttl = allow && ttlSeconds !== undefined ? { ttlSeconds } : {};
    void this.run(() => ok(this.agent.POST('/api/vault/approvals/{engine}/{id}', { params: { path: { engine: a.engine, id: a.id } }, body: { decision: allow ? 'allow' : 'deny', ...ttl } })),
      allow ? `Allowed ${a.r.vmName}` : `Denied ${a.r.vmName}`).then(done => this.answeredWith(key, done));
  }

  /** After an answer: a request whose answer failed comes back, if the engine still holds it. */
  private async answeredWith(key: string, done: boolean) {
    if (!done) { this.answeredKeys.delete(key); await this.loadRequests(); }
    await this.loadVault();
  }

  /** Takes the file off the screen at once and answers it at the engine that found it. One decided meanwhile elsewhere
      stays away; one whose answer failed comes back. */
  answerFile(key: string, action: FileAction): Promise<boolean> {
    const f = this.s.vaultFiles.find(x => x.id === key);
    if (!f) return Promise.resolve(true);
    this.answeredKeys.add(key);
    this.emit({ vaultFiles: this.s.vaultFiles.filter(x => x.id !== key) });
    const [engine, id] = splitRequestKey(key);
    const name = f.path.split('/').pop() || f.path;
    return (async () => {
      try {
        await ok(this.agent.POST('/api/vault/files/{engine}/{id}', { params: { path: { engine, id } }, body: { action } }));
        this.note(`${action === 'keep' ? 'Kept' : action === 'redact' ? 'Redacting' : 'Deleting'} ${name}`);
        return true;
      } catch (e) {
        if (e instanceof ApiError && e.status === 404 && e.code === 'not-found') { this.note(`${name}: decided already`); return true; }
        this.note(errText(e));
        this.answeredKeys.delete(key);
        await this.loadRequests();
        return false;
      }
    })();
  }

  enterSecret(key: string, value: string | null, username?: string) {
    const a = this.answer(key);
    if (!a) return;
    const path = { params: { path: { engine: a.engine, id: a.id } } };
    if (value === null) {
      void this.run(() => ok(this.agent.POST('/api/vault/entry-requests/{engine}/{id}/decline', path)), 'Declined').then(done => this.answeredWith(key, done));
      return;
    }
    const u = username?.trim();
    void (async () => {
      let done = true;
      try {
        await ok(this.agent.POST('/api/vault/entry-requests/{engine}/{id}', { ...path, body: u ? { value, username: u } : { value } }));
        this.note(`Saved ${a.r.secret}`);
      } catch (e) {
        // A name taken meanwhile ends the request at the engine; anything else leaves it to answer again.
        const exists = e instanceof ApiError && e.code === 'exists';
        done = exists;
        this.note(exists ? `${a.r.secret} exists already; nothing was overwritten` : errText(e));
      }
      await this.answeredWith(key, done);
    })();
  }

  addSecret(name: string, note: string, value: string, username?: string) {
    const u = username?.trim();
    void this.run(() => ok(this.agent.POST('/api/vault/secrets', { body: { name: name.trim(), description: note, value, ...(u ? { username: u } : {}), autoApprove: false } })), `Added ${name.trim()}`)
      .then(() => this.loadVault());
  }

  updateSecret(name: string, change: SecretUpdate) {
    const body: { username?: string; value?: string } = {};
    if (change.username !== undefined) body.username = change.username.trim();
    if (change.value) body.value = change.value;
    if (!Object.keys(body).length) return;
    void this.run(() => ok(this.agent.PATCH('/api/vault/secrets/{name}', { params: { path: { name } }, body })), `Updated ${name}`).then(() => this.loadVault());
  }

  async revealSecret(name: string): Promise<RevealedSecret> {
    const r = await ok(this.agent.POST('/api/vault/secrets/{name}/reveal', { params: { path: { name } } }));
    return { username: r.username, value: r.value };
  }

  deleteSecret(name: string) {
    void this.run(() => ok(this.agent.DELETE('/api/vault/secrets/{name}', { params: { path: { name } } })), `Deleted ${name}`).then(() => this.loadVault());
  }

  setAutoApprove(name: string, on: boolean) {
    void this.run(() => ok(this.agent.PUT('/api/vault/secrets/{name}/auto-approve', { params: { path: { name } }, body: { on } }))).then(() => this.loadVault());
  }

  setVaultMode(hostId: string, mode: 'available' | 'locked') {
    if (!this.slices.has(hostId)) return;
    void this.run(() => ok(this.agent.PUT('/api/vault/engines/{engine}/mode', { params: { path: { engine: hostId } }, body: { mode } })), 'Saved').then(() => this.loadVault());
  }

  /** Ends a lease at the engine that holds it; the VM loses the value at its next check. */
  takeBack(leaseId: string) {
    if (!this.s.leases.some(l => l.id === leaseId)) return;
    const [engine, id] = splitRequestKey(leaseId);
    void this.run(() => ok(this.agent.DELETE('/api/vault/leases/{engine}/{id}', { params: { path: { engine, id } } })), 'Taken back').then(() => this.loadVault());
  }

  /* --- devices: pairing approves a new device by the code it shows --- */

  startPairing() { this.approving = null; this.emit({ pairing: { state: 'code' } }); }

  enterPairingCode(code: string) {
    const id = code.trim();
    if (!id) return;
    void (async () => {
      try {
        const r = await ok(this.agent.GET('/api/pairing/requests/{id}', { params: { path: { id } } }));
        this.approving = { id: r.pairingId, publicKey: r.publicKey, name: r.name };
        this.emit({ pairing: { state: 'confirm', words: r.words, deviceName: r.name } });
      } catch (e) {
        this.emit({ pairing: { state: 'code', problem: errText(e) } });
      }
    })();
  }

  confirmPairing(accept: boolean) {
    const a = this.approving;
    this.approving = null;
    if (!accept || !a) { this.emit({ pairing: null }); return; }
    void this.run(async () => {
      await ok(this.agent.POST('/api/pairing/requests/{id}/approve', { params: { path: { id: a.id } }, body: { publicKey: a.publicKey } }));
      this.emit({ pairing: { state: 'done', deviceName: a.name } });
      await this.loadDevices();
    });
  }

  cancelPairing() { this.approving = null; this.emit({ pairing: null }); }

  revokeDevice(deviceId: string) {
    const dev = this.s.devices.find(d => d.id === deviceId);
    if (!dev || dev.me) return;
    void this.run(async () => {
      const r = await ok(this.agent.DELETE('/api/devices/{id}', { params: { path: { id: deviceId } } }));
      this.emit({ revocation: { deviceId, deviceName: dev.name, hosts: r.engines.map(e => ({ name: e.name, confirmed: e.confirmed })), rotate: [] } });
      await Promise.all([this.loadDevices(), this.loadRotate(deviceId)]);
    }, `${dev.name} revoked`);
  }

  /** Pairs a phone approver on one host and optionally attaches a one-time T3 Code pairing link for a VM on that host. */
  async pairPhone(hostId: string, label: string, vmId?: string | null): Promise<PhonePairingResult> {
    const sl = this.slices.get(hostId);
    if (!sl) throw new Error('No such host');
    const clean = label.trim() || 'Phone';
    let t3Url: string | null = null;
    let vmName: string | null = null;
    if (vmId) {
      const ref = this.vmRef(vmId);
      if (!ref || ref.engine !== hostId) throw new Error('Pick a VM on that host');
      const t3 = await ok(this.agent.POST('/api/connections/{engine}/{vm}/t3-pairing', { params: { path: { engine: ref.engine, vm: ref.name } } }));
      t3Url = t3.links?.find(l => l.kind === 'proxy')?.pairUrl ?? t3.links?.[0]?.pairUrl ?? t3.pairUrl;
      vmName = ref.name;
    }
    const paired = await ok(this.engine(hostId).POST('/api/v1/vault/devices', { body: { label: clean } }));
    const { url, sameOriginSkipped } = buildPhonePairingUrl(paired.webUrl, paired.token, t3Url);
    const note = sameOriginSkipped
      ? 'T3 Code shares this host address, so the link pairs approvals only.'
      : paired.webUrlSource === 'default'
        ? 'Uses this host’s self-signed address. Set Vault web URL in Host configuration to use a proxy.'
        : undefined;
    await this.loadPhoneApprovers();
    return {
      hostId,
      hostName: sl.view.name,
      deviceId: paired.id,
      label: clean,
      vmName: sameOriginSkipped ? null : vmName,
      url,
      webUrl: paired.webUrl,
      webUrlSource: paired.webUrlSource,
      note,
    };
  }

  revokePhone(hostId: string, deviceId: string) {
    if (!this.slices.has(hostId)) return;
    const dev = this.s.phoneApprovers.find(p => p.hostId === hostId && p.id === deviceId);
    void this.run(async () => {
      await ok(this.engine(hostId).DELETE('/api/v1/vault/devices/{id}', { params: { path: { id: deviceId } } }));
      await this.loadPhoneApprovers();
    }, dev ? `${dev.label} revoked` : 'Revoked');
  }

  /** A revoked device's page opened from the list: the engines that acknowledged it and the secrets to rotate. */
  openRevocation(deviceId: string) {
    if (this.s.revocation?.deviceId === deviceId) return;
    const dev = this.deviceItems.find(d => d.id === deviceId);
    if (!dev || !dev.revoked) return;
    const hosts = [...this.slices.values()].map(sl => ({ name: sl.view.name, confirmed: !!sl.view.engineId && dev.acknowledgedBy.includes(sl.view.engineId) }));
    this.emit({ revocation: { deviceId, deviceName: dev.name, hosts, rotate: [] } });
    void this.loadRotate(deviceId);
  }

  /** Every secret the device could read, to rotate at its source. */
  private async loadRotate(deviceId: string) {
    try {
      const list = await ok(this.agent.GET('/api/devices/{id}/secrets', { params: { path: { id: deviceId } } }));
      const r = this.s.revocation;
      if (r?.deviceId !== deviceId) return;
      this.emit({ revocation: { ...r, rotate: list.map(x => ({ secret: x.name, last: this.s.secrets.find(y => y.name === x.name)?.last ?? '–', done: false })) } });
    } catch (e) {
      this.note(errText(e));
    }
  }

  /** A mark for this page only: rotating happens at the secret's source. */
  markRotated(secret: string) {
    const r = this.s.revocation;
    if (r) this.emit({ revocation: { ...r, rotate: r.rotate.map(x => (x.secret === secret ? { ...x, done: !x.done } : x)) } });
  }
  closeRevocation() { this.emit({ revocation: null }); }

  /* --- hosts --- */

  private hostAct(hostId: string, fn: (c: EngineClient) => Promise<unknown>, done?: string) {
    if (!this.slices.has(hostId)) return;
    void this.run(() => fn(this.engine(hostId)), done, hostId);
  }

  /** A host added after the first run, with the fingerprint the user confirmed; its VMs show once it is read. */
  async addHost(req: AddHostRequest): Promise<void> {
    const windows = req.signIn === 'windows';
    if (windows && !this.windows) throw new Error('Windows sign-in works on Windows only');
    const token = windows ? null : (req.token ?? '').trim() || null;
    if (!windows && !token) throw new Error('Enter your token for this host');
    const id = await this.addEngine(req.address.trim(), token, req.pin, undefined, windows);
    this.note(`Added ${this.slices.get(id)?.view.name ?? 'the host'}`);
    await this.load();
  }

  /** This device forgets the host and its sign-in; nothing on the host changes. */
  removeHost(hostId: string) {
    const name = this.slices.get(hostId)?.view.name ?? hostId;
    void this.run(async () => {
      await ok(this.agent.DELETE('/api/engines/{id}', { params: { path: { id: hostId } } }));
      this.slices.delete(hostId);
      this.clients.delete(hostId);
      this.compose();
      await this.load();
    }, `Removed ${name}`);
  }

  updateHost(hostId: string) {
    this.hostAct(hostId, c => ok(c.POST('/api/v1/host/updates/run')), `Updating ${this.slices.get(hostId)?.view.name ?? ''}`);
  }

  updateHostVms(hostId: string) {
    this.hostAct(hostId, c => ok(c.POST('/api/v1/host/vms/reprovision')), 'Reprovisioning every VM on this host, one after the other');
  }

  setRepairAuto(hostId: string, on: boolean) {
    const repair = this.repairSwitch(hostId, { auto: on });
    if (!repair) return;
    this.hostAct(hostId, c => ok(c.PUT('/api/v1/host/config', { body: { repair } as never })), on ? 'The repair agent starts by itself' : 'The repair agent starts when asked');
  }

  setRepairChat(hostId: string, on: boolean) {
    const repair = this.repairSwitch(hostId, { chat: on });
    if (!repair) return;
    this.hostAct(hostId, c => ok(c.PUT('/api/v1/host/config', { body: { repair } as never })), on ? 'The repair runs in Construct\'s chat' : 'The repair runs in T3 Code');
  }

  setHostStoragePath(hostId: string, path: string | null, moveAllVms = false) {
    const next = path?.trim() ? path.trim() : null;
    const sl = this.slices.get(hostId);
    if (!sl) return;
    void this.run(async () => {
      const c = this.engine(hostId);
      await ok(c.PUT('/api/v1/host/config', { body: { storage: { vmStorageRoot: next } } as never }));
      if (sl.admin) sl.admin.vmStorageRoot = next;
      this.compose();
      if (moveAllVms) {
        const res = await ok(c.POST('/api/v1/host/vms/storage/move', { body: { destinationPath: next } }));
        if (res.vms.length > 0) this.note(`Saved default path; moving ${res.vms.length} ${res.vms.length === 1 ? 'VM' : 'VMs'}`);
        else this.note('Saved default disk path; all VMs are already there');
      } else {
        this.note(next ? 'Saved default disk path' : 'Reset default disk path to Hyper-V default');
      }
    }, undefined, hostId);
  }

  moveVmStorage(hostId: string, vmName: string, destinationPath: string | null) {
    const next = destinationPath?.trim() ? destinationPath.trim() : null;
    void this.run(async () => {
      const c = this.engine(hostId);
      const r = await ok(c.POST('/api/v1/vms/{name}/storage/move', { params: { path: { name: vmName } }, body: { destinationPath: next } }));
      await this.track(hostId, r.jobId, { kind: 'move' });
    }, `Moving ${vmName}`, hostId);
  }

  /** The repair section with one switch changed. A section is replaced whole, so the switch shows its new position at
      once: a second switch flipped before the host is read again must not send the first one's old position. */
  private repairSwitch(hostId: string, change: { auto?: boolean; chat?: boolean }): { auto: boolean; chat: boolean } | null {
    const a = this.slices.get(hostId)?.admin;
    if (a?.repairAuto === undefined) return null;
    const repair = { auto: change.auto ?? a.repairAuto, chat: change.chat ?? a.repairChat ?? false };
    a.repairAuto = repair.auto;
    a.repairChat = repair.chat;
    this.compose();
    return repair;
  }

  setLanAccess(hostId: string, on: boolean) {
    if (this.s.hosts.find(h => h.id === hostId)?.lan === undefined) return;
    this.hostAct(hostId, c => ok(c.PUT('/api/v1/host/lan-access', { body: { enabled: on } })), on ? 'Reachable on the LAN' : 'This PC only');
  }

  addUser(hostId: string, u: { name: string; role: 'admin' | 'user'; maxVms: number; hostForwards: HostUser['hostForwards'] }) {
    const name = u.name.trim();
    const sl = this.slices.get(hostId);
    if (!name || !sl) return;
    void this.run(async () => {
      const c = this.engine(hostId);
      await ok(c.POST('/api/v1/users', { body: { name, role: u.role, maxVms: u.maxVms, allowHostForwards: u.hostForwards === 'default' ? null : u.hostForwards === 'allowed' } }));
      const t = await ok(c.POST('/api/v1/users/{name}/tokens', { params: { path: { name } }, body: { label: 'first client' } }));
      this.emit({ handout: { hostId, user: name, address: sl.view.url, token: t.token } });
    }, `Added ${name}`, hostId);
  }

  saveUser(hostId: string, u: HostUser) {
    this.hostAct(hostId, async c => {
      const path = { params: { path: { name: u.name } } };
      await ok(c.PUT('/api/v1/users/{name}', { ...path, body: {
        role: u.role, enabled: u.enabled, maxVms: u.maxVms, allowHostForwards: u.hostForwards === 'default' ? null : u.hostForwards === 'allowed',
        allowHttpsForwards: u.httpsForwards, allowNested: u.nested === 'inherit' ? null : u.nested === 'on',
      } }));
      await ok(c.PUT('/api/v1/users/{name}/allowance', { ...path, body: allowanceOf(u) }));
    }, 'Saved');
  }

  removeUser(hostId: string, name: string) {
    this.hostAct(hostId, c => ok(c.DELETE('/api/v1/users/{name}', { params: { path: { name } } })), `Removed ${name}`);
  }

  issueToken(hostId: string, user: string, label: string) {
    const sl = this.slices.get(hostId);
    if (!sl) return;
    this.hostAct(hostId, async c => {
      const t = await ok(c.POST('/api/v1/users/{name}/tokens', { params: { path: { name: user } }, body: { label: label.trim() || 'token' } }));
      this.emit({ handout: { hostId, user, address: sl.view.url, token: t.token } });
    });
  }

  revokeToken(hostId: string, user: string, tokenId: string) {
    this.hostAct(hostId, c => ok(c.DELETE('/api/v1/users/{name}/tokens/{id}', { params: { path: { name: user, id: tokenId } } })), 'Token revoked');
  }

  closeHandout() { this.emit({ handout: null }); }

  hostVmAction(hostId: string, vm: string, action: 'start' | 'restart' | 'shutdown' | 'delete' | 'console' | 'rotate-token' | 'toggle-shared' | 'renew-lease') {
    const path = { params: { path: { name: vm } } };
    const hv = this.s.hosts.find(h => h.id === hostId)?.vms.find(v => v.name === vm);
    switch (action) {
      case 'console': this.hostConsole(hostId, vm); return;
      case 'rotate-token':
        // One request: the engine rotates the token only once the provision that hands it to the VM is admitted, so a
        // busy VM or a host in maintenance refuses it with the old token still working.
        this.hostAct(hostId, c => ok(c.POST('/api/v1/vms/{name}/token', { ...path, body: { kind: null, reprovision: true, requestId: `token-${crypto.randomUUID()}` } })),
          `New token for ${vm}; reprovisioning it`);
        return;
      case 'start': case 'restart': case 'shutdown':
        this.hostAct(hostId, c => ok(c.POST('/api/v1/vms/{name}/lifecycle', { ...path, body: { action, ...(action === 'start' && hv?.role === 'child' ? { lifetime: '12h' } : {}) } as never })),
          action === 'start' ? `Starting ${vm}` : action === 'restart' ? `Restarting ${vm}` : `Shutting down ${vm}`);
        return;
      case 'delete': {
        // A primary with children: the screen listed them and the admin typed the name.
        const kids = new Set(this.s.hosts.find(h => h.id === hostId)?.vms.filter(v => v.parent === vm).map(v => v.name) ?? []);
        this.hostAct(hostId, c => this.deleteNamed(c, vm, kids), `Deleting ${vm}`);
        return;
      }
      case 'toggle-shared': this.hostAct(hostId, c => ok(c.PUT('/api/v1/vms/{name}/sharing', { ...path, body: { scope: hv?.shared ? 'private' : 'host' } as never })), 'Saved'); return;
      case 'renew-lease': this.hostAct(hostId, c => ok(c.POST('/api/v1/vms/{name}/lease', { ...path, body: {} as never })), 'Lifetime restarted'); return;
    }
  }

  /** A host VM's console opens through a primary VM of the user on that host: the user's own VM, the parent of
      the user's child VM, or (for a VM shared on the host) any running primary of the user there. */
  private hostConsole(hostId: string, vm: string) {
    const target = consoleRoute(this.s, hostId, vm);
    if (!target) { this.note('The console opens through a running VM of yours on this host'); return; }
    this.openConsole(target.vmId, target.child);
  }

  saveHostVm(hostId: string, vm: string, patch: Partial<Pick<HostVm, 'cpus' | 'memMaxGb' | 'network'>>) {
    const hv = this.s.hosts.find(h => h.id === hostId)?.vms.find(v => v.name === vm);
    if (!hv) return;
    this.hostAct(hostId, async c => {
      const path = { params: { path: { name: vm } } };
      if (hv.role === 'child') {
        if ((patch.cpus !== undefined && patch.cpus !== hv.cpus) || (patch.memMaxGb !== undefined && patch.memMaxGb !== hv.memMaxGb))
          await ok(c.PUT('/api/v1/vms/{name}/hardware', { ...path, body: { cpus: patch.cpus ?? hv.cpus, ramMb: (patch.memMaxGb ?? hv.memMaxGb) * 1024 } as never }));
      } else {
        if (patch.cpus !== undefined && patch.cpus !== hv.cpus) await ok(c.PUT('/api/v1/vms/{name}/cpu', { ...path, body: { cpus: patch.cpus } }));
        if (patch.memMaxGb !== undefined && patch.memMaxGb !== hv.memMaxGb) await ok(c.PUT('/api/v1/vms/{name}/memory', { ...path, body: { ramGb: patch.memMaxGb } }));
      }
      if (hv.role === 'primary' && patch.network !== undefined && patch.network !== hv.network) await ok(c.PUT('/api/v1/vms/{name}/network', { ...path, body: { mode: patch.network === 'default' ? null : patch.network } as never }));
    }, hv.saved && ((patch.memMaxGb !== undefined && patch.memMaxGb !== hv.memMaxGb) || (patch.cpus !== undefined && patch.cpus !== hv.cpus))
      ? 'Saved; applies once the VM is powered off (a saved VM keeps its RAM until its saved state is discarded)'
      : 'Saved, applies at the next restart');
  }

  /** One VM's admin controls, each from its own route; a route that fails (or does not apply to this VM) leaves its part out. */
  async hostVmAdmin(hostId: string, vm: string): Promise<HostVmAdmin> {
    const c = this.engine(hostId);
    const hv = this.s.hosts.find(h => h.id === hostId)?.vms.find(v => v.name === vm);
    const primary = hv?.role !== 'child';
    const path = { params: { path: { name: vm } } };
    const problems: string[] = [];
    const read = <T,>(what: string, p: Promise<{ data?: T; error?: unknown; response: Response }>) =>
      ok(p).catch((e: unknown) => { if (!(e instanceof ApiError && (e.status === 404 || e.status === 400 || e.status === 409))) problems.push(`${what}: ${errText(e)}`); return null; });
    const [o, n, m, x, i] = await Promise.all([
      primary ? read('Overrides', c.GET('/api/v1/vms/{name}/overrides', path)) : null,
      primary ? read('Address', c.GET('/api/v1/vms/{name}/network', path)) : null,
      primary ? read('Memory floor', c.GET('/api/v1/vms/{name}/memory-floor', path)) : null,
      primary ? read('Nested virtualization', c.GET('/api/v1/vms/{name}/nested', path)) : null,
      read('Idle policy', c.GET('/api/v1/vms/{name}/idle-policy', path)),
    ]);
    return toHostVmAdmin(o, n, m, x, i, problems);
  }

  async saveHostVmAdmin(hostId: string, vm: string, patch: HostVmAdminPatch): Promise<HostVmAdmin> {
    const c = this.engine(hostId);
    const path = { params: { path: { name: vm } } };
    try {
      switch (patch.part) {
        case 'overrides': {
          const v = patch.value;
          if (!v) { await ok(c.DELETE('/api/v1/vms/{name}/overrides', path)); break; }
          await ok(c.PUT('/api/v1/vms/{name}/overrides', { ...path, body: {
            allowChildCreation: v.allowChildCreation, maxRetainedChildren: v.maxRetainedChildren,
            maxChildLifetimeSeconds: lifetimeSeconds(v),
            allowNeverLifetime: v.allowNeverLifetime, allowSharing: v.allowSharing,
          } }));
          break;
        }
        case 'network': {
          const address = patch.value.address.trim();
          const dns = patch.value.dns.map(d => d.trim()).filter(Boolean);
          await ok(c.PUT('/api/v1/vms/{name}/network', { ...path, body: { address: address || null, gateway: address ? patch.value.gateway.trim() || null : null, dns: address && dns.length ? dns : null } as never }));
          break;
        }
        case 'memoryFloor': await ok(c.PUT('/api/v1/vms/{name}/memory-floor', { ...path, body: { minimumRamGb: patch.value } })); break;
        case 'nested': await ok(c.PUT('/api/v1/vms/{name}/nested', { ...path, body: { enabled: patch.value } })); break;
        case 'idle': {
          const r = await ok(c.PUT('/api/v1/vms/{name}/idle-policy', { ...path, body: { timeoutMinutes: patch.value.timeoutMinutes, action: patch.value.action } }));
          const sl = this.slices.get(hostId);
          if (sl) {
            const key = [...sl.parts.keys()].find(k => k.toLowerCase() === vm.toLowerCase());
            if (key) sl.parts.set(key, { ...sl.parts.get(key), boot: undefined });
          }
          if (r.clamped) {
            this.note(`Saved as ${r.timeoutMinutes} min (${r.action === 'off' ? 'Never' : r.action}) — limited by idle policy`);
            return this.hostVmAdmin(hostId, vm);
          }
          break;
        }
      }
    } finally {
      void this.refreshEngine(hostId);
    }
    this.note('Saved');
    return this.hostVmAdmin(hostId, vm);
  }

  /** The host's inventory read again now (the slow poll reads the cached one). */
  reinventory(hostId: string) {
    this.hostAct(hostId, c => ok(c.GET('/api/v1/host/capacity', { params: { query: { refresh: true } } })), 'Inventory read again');
  }

  prepareWindows(hostId: string, mediaId: string) {
    this.hostAct(hostId, c => ok(c.POST('/api/v1/media/{id}/prepare-windows', { params: { path: { id: mediaId } } } as never)), 'Preparing the Windows image');
  }

  installPfx(hostId: string, pfxBase64: string, password: string) {
    const pfx = pfxBase64.replace(/\s+/g, '');
    if (!pfx || !/^[A-Za-z0-9+/]+={0,2}$/.test(pfx)) { this.note('That is not a PFX file'); return; }
    this.hostAct(hostId, c => ok(c.PUT('/api/v1/host/https/certificate', { body: { certificatePem: null, privateKeyPem: null, pfx, password: password || null } })), 'Certificate installed');
  }

  deleteMedia(hostId: string, name: string) {
    const m = this.slices.get(hostId)?.admin?.media.find(x => x.name === name);
    if (m) this.hostAct(hostId, c => ok(c.DELETE('/api/v1/media/{id}', { params: { path: { id: m.id } } })), `Deleted ${name}`);
  }

  cleanupMedia(hostId: string) { this.hostAct(hostId, c => ok(c.POST('/api/v1/media/cleanup')), 'Cleanup started'); }

  acquireWindows(hostId: string, product: string, edition: string, language: string) {
    this.hostAct(hostId, c => ok(c.POST('/api/v1/media/acquire-windows', { body: { windows: product, edition, lang: language } as never })), 'Download started');
  }

  addWinKey(hostId: string, key: Omit<WinKey, 'id' | 'partial' | 'used' | 'held'> & { key: string }) {
    const notes = key.notes?.trim() || null;
    const budget = key.kind === 'MAK' && key.budget ? key.budget : null;
    this.hostAct(hostId, c => ok(c.POST('/api/v1/host/windows/keys', { body: { product: key.product, edition: key.edition, kind: key.kind, key: key.key.trim(), budget, notes } as never })), 'Key added');
  }

  removeWinKey(hostId: string, id: string) {
    this.hostAct(hostId, c => ok(c.DELETE('/api/v1/host/windows/keys/{id}', { params: { path: { id } } } as never)));
  }

  private guest(hostId: string, name: string) { return this.slices.get(hostId)?.admin?.windows.winGuests.find(g => g.name === name); }

  assignWinKey(hostId: string, guest: string, keyId: string) {
    const g = this.guest(hostId, guest);
    if (g) this.hostAct(hostId, c => ok(c.POST('/api/v1/host/windows/guests/{name}/assign', { params: { path: { name: guest } }, body: { incarnation: g.incarnation, keyId } } as never)), `Key assigned to ${guest}`);
  }

  activateWindows(hostId: string, guest: string) {
    const g = this.guest(hostId, guest);
    if (g) this.hostAct(hostId, c => ok(c.POST('/api/v1/host/windows/guests/{name}/reactivate', { params: { path: { name: guest } }, body: { incarnation: g.incarnation, operationId: crypto.randomUUID() } } as never)), `Activating ${guest}`);
  }

  cancelHostJob(hostId: string, jobId: string) {
    this.hostAct(hostId, c => ok(c.POST('/api/v1/jobs/{id}/cancel', { params: { path: { id: jobId } } })), 'Cancelling');
  }

  /** A failed provision or reinstall on the host's Operations page; the engine retries it with the VM's stored settings
      (through the agent: the user's own VM gets this device's clone credentials, another user's none). */
  retryHostJob(hostId: string, jobId: string) {
    if (!this.s.hosts.find(h => h.id === hostId)?.jobs.some(j => j.id === jobId && j.retry)) return;
    this.hostAct(hostId, () => ok(this.agent.POST('/api/engines/{engine}/jobs/{id}/retry', { params: { path: { engine: hostId, id: jobId } }, body: {} as never })), 'Retrying');
  }

  setUsageWindow(hostId: string, window: Host['usage']['window']) {
    const sl = this.slices.get(hostId);
    if (!sl) return;
    sl.usageWindow = window;
    void this.refreshEngine(hostId);
  }

  saveConfig(hostId: string, section: string, json: string): string | null {
    let value: unknown;
    try { value = JSON.parse(json); } catch (e) { return (e as Error).message; }
    this.hostAct(hostId, c => ok(c.PUT('/api/v1/host/config', { body: { [section]: value } as never })), `Saved ${section}`);
    return null;
  }

  installCertificate(hostId: string, pem: string) {
    const key = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]+?-----END [A-Z ]*PRIVATE KEY-----/.exec(pem)?.[0] ?? null;
    const certs = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g);
    if (!certs) { this.note('That is not a PEM certificate'); return; }
    this.hostAct(hostId, c => ok(c.PUT('/api/v1/host/https/certificate', { body: { certificatePem: certs.join('\n'), privateKeyPem: key, pfx: null, password: null } })), 'Certificate installed');
  }

  removeCertificate(hostId: string) { this.hostAct(hostId, c => ok(c.DELETE('/api/v1/host/https/certificate')), 'Certificate removed'); }

  /* --- this device --- */

  setPrefs(patch: Partial<Prefs>) {
    const prefs = { ...this.s.prefs, ...patch };
    this.emit({ prefs });
    store.set(PREFS_KEY, { theme: prefs.theme, scheme: prefs.scheme });
    if (patch.autoUpdate !== undefined) {
      // This device updates itself, and each engine reprovisions the user's VMs after a release.
      this.deviceAutoUpdate = patch.autoUpdate;
      void this.run(() => ok(this.agent.PUT('/api/device/settings', { body: { autoUpdate: patch.autoUpdate } }))).then(() => this.loadDevice());
      for (const [id, sl] of this.slices) {
        if (sl.autoReprovision !== null) sl.autoReprovision = patch.autoUpdate;
        void this.run(() => ok(this.engine(id).PUT('/api/v1/me/updates', { body: { autoReprovision: patch.autoUpdate! } })), undefined, id);
      }
      this.setHostsAutoUpdate(patch.autoUpdate);
    }
    if (patch.channel !== undefined || patch.startWithOs !== undefined) {
      const body = { ...(patch.channel !== undefined ? { channel: patch.channel } : {}), ...(patch.startWithOs !== undefined ? { startWithOs: patch.startWithOs } : {}) };
      void this.run(() => ok(this.agent.PUT('/api/device/settings', { body })), 'Saved').then(() => this.loadDevice());
    }
    if (patch.notifications !== undefined)
      void this.run(() => ok(this.agent.PUT('/api/device/settings', { body: { notifications: patch.notifications } })), 'Saved').then(() => this.loadDevice());
    // An empty id is the system default; the passthrough records from it from its next start.
    if (patch.micDevice !== undefined)
      void this.run(() => ok(this.agent.PUT('/api/device/settings', { body: { micDevice: patch.micDevice ?? '' } })), 'Saved; applies when the microphone starts next')
        .then(() => this.loadDevice());
  }

  async microphones(): Promise<Microphone[]> {
    const r = await ok(this.agent.GET('/api/device/microphones'));
    return r.devices.map(d => ({ id: d.id, name: d.name, isDefault: d.isDefault }));
  }

  dismissAutoUpdateTip() {
    this.dismissed.add(AUTO_UPDATE_TIP_KEY);
    store.set(AUTO_UPDATE_TIP_STORE, true);
    this.compose();
    void this.agent.POST('/api/notices/dismissed', { body: { key: AUTO_UPDATE_TIP_KEY } }).catch(() => { /* hidden here; the others keep it */ });
  }

  enableAutoUpdateFromTip() {
    this.dismissAutoUpdateTip();
    this.setPrefs({ autoUpdate: true });
    this.note('Automatic updates enabled');
  }

  /** Each host the user administers updates itself with the switch (`updates.auto`), as this device and the user's VMs
      do: one switch for everything the user owns (owner, 2026-11-24). A host the user does not administer follows its
      admin. The section is replaced whole, from the stored one with only `auto` changed. */
  private setHostsAutoUpdate(on: boolean) {
    for (const [id, sl] of this.slices) {
      if (sl.me?.role !== 'admin' || !sl.admin?.updates) continue;
      const raw = sl.admin.config.find(c => c.name === 'updates')?.json;
      if (!raw) continue;
      let updates: Record<string, unknown>;
      try { updates = JSON.parse(raw) as Record<string, unknown>; } catch { continue; }
      sl.admin.updates = { ...sl.admin.updates, auto: on };
      if (updates.auto === on) continue;
      // The cached section follows the write at once, so a switch flipped back before the host is read again sends
      // its own position instead of comparing with the old one.
      const next = { ...updates, auto: on };
      sl.admin.config = sl.admin.config.map(c => c.name === 'updates' ? { ...c, json: JSON.stringify(next, null, 2) } : c);
      void this.run(() => ok(this.engine(id).PUT('/api/v1/host/config', { body: { updates: next } as never })), undefined, id);
    }
    this.compose();
  }

  /** A new recovery code; the old one stops working. The agent never shows a code twice. */
  async showRecoveryCode(): Promise<string[]> {
    const r = await ok(this.agent.POST('/api/device/recovery-code'));
    return codeGroups(r.recoveryCode);
  }

  /** Saved through the agent's save dialog (a plain browser tab without one downloads it); printed from a frame of its own. */
  exportRecoveryCode(how: 'file' | 'print', code: string[], account?: string | null) {
    if (!code.length) return;
    if (how === 'print') { printText('Construct recovery code', recoveryText(code, account)); return; }
    void this.run(async () => {
      const r = await this.saveText('construct-recovery-code.txt', recoveryText(code, account), { label: 'Text file', extension: 'txt', type: 'text/plain' });
      if (r.saved) this.note(r.path ? `Saved to ${r.path}` : 'Download requested');
    });
  }
  openLog() { void this.run(() => ok(this.agent.POST('/api/device/log'))); }

  /* --- first run --- */

  firstRunStart(req: FirstRunRequest) {
    const fr = this.s.firstRun;
    if (!fr || fr.busy) return;
    const set = (p: Partial<NonNullable<State['firstRun']>>) => this.emit({ firstRun: { ...(this.s.firstRun ?? fr), ...p } });
    set({ busy: true, problem: null, restart: null });
    void (async () => {
      try {
        if (req.where === 'this-pc') { await this.firstRunThisPc(req.deviceName.trim(), set); return; }
        const windows = req.how === 'setup' && req.signIn === 'windows';
        if (windows && !this.windows) throw new Error('Windows sign-in works on Windows only');
        const token = req.how === 'setup' && !windows ? (req.token ?? '').trim() || null : null;
        const address = req.address.trim();
        // The engine on this machine is trusted as found; any other only with the fingerprint the user confirmed.
        let engine: string;
        if (fr.localAddress && address === fr.localAddress) {
          const local = await this.agent.GET('/api/engines/local');
          if (local.response.status !== 200 || !local.data) throw new Error('No Construct engine runs on this PC');
          engine = await this.addEngine(local.data.url, token, local.data.pin, local.data, windows);
        } else engine = await this.addEngine(address, token, req.pin ?? null, undefined, windows);
        const deviceName = req.deviceName.trim();
        if (req.how === 'setup') {
          const r = await ok(this.agent.POST('/api/device/setup', { body: { engine, deviceName } }));
          let account: string | null = null;
          try { account = (await ok(this.agent.GET('/api/state'))).device.account ?? null; } catch { /* shown without it */ }
          this.codeIssue = r.issue;
          set({ busy: false, step: 'code', code: codeGroups(r.recoveryCode), account });
        } else if (req.how === 'pair') {
          const p = await ok(this.agent.POST('/api/pairing', { body: { engine, deviceName } }));
          set({ busy: false, step: 'pairing', pairing: { code: p.pairingId, words: p.words, expiresAt: p.expiresAt } });
        } else {
          await ok(this.agent.POST('/api/device/recover', { body: { engine, account: (req.account ?? '').trim(), recoveryCode: (req.code ?? '').trim(), deviceName } }));
          this.emit({ firstRun: null });
          await this.load();
        }
      } catch (e) {
        set({ busy: false, problem: errText(e) });
      }
    })();
  }

  /** A new account on this PC's engine: set up first (one admin prompt) unless this agent holds it already, then the
      first-device setup against exactly that engine, with the code to show. Windows needing a restart ends it there. */
  private async firstRunThisPc(deviceName: string, set: (p: Partial<NonNullable<State['firstRun']>>) => void) {
    const fr = this.s.firstRun;
    if (!fr?.thisPc) throw new Error('This device cannot run an engine');
    if (!deviceName) throw new Error('Name this device');
    let engine: string;
    if (fr.thisPc === 'known') {
      const local = await this.agent.GET('/api/engines/local');
      if (local.response.status !== 200 || !local.data?.known) throw new Error('No Construct engine runs on this PC');
      engine = local.data.known;
    } else {
      this.restartLater = false;
      await ok(this.agent.POST('/api/engines/local/setup'));
      const v = await this.engineSetupDone(progress => set({ progress }));
      set({ progress: null });
      if (v.state === 'restart') { set({ busy: false, restart: v.message ?? RESTART_LINE }); return; }
      if (v.state !== 'done' || !v.engine) throw new Error(v.message ?? 'The engine could not be set up; retry');
      engine = v.engine;
      // From here on this PC's engine is the agent's: a retry or a reload goes on with it.
      set({ thisPc: 'known' });
    }
    if (!this.slices.has(engine)) {
      const st = await ok(this.agent.GET('/api/state'));
      const e = st.engines.find(x => x.id === engine);
      if (e) this.slices.set(engine, newSlice(e));
    }
    const r = await ok(this.agent.POST('/api/device/setup', { body: { engine, deviceName } }));
    let account: string | null = null;
    try { account = (await ok(this.agent.GET('/api/state'))).device.account ?? null; } catch { /* shown without it */ }
    this.codeIssue = r.issue;
    set({ busy: false, step: 'code', code: codeGroups(r.recoveryCode), account });
  }

  /** Waits until this PC's engine setup is no longer running: on its event, or a read every two seconds; `progress`
      sees its bar meanwhile. */
  private async engineSetupDone(progress?: (p: { pct: number; label: string } | null) => void) {
    for (;;) {
      const v = await ok(this.agent.GET('/api/engines/local/setup'));
      if (v.state !== 'running') return v;
      progress?.(v.progress ? { pct: v.progress.percent, label: v.progress.label } : null);
      await new Promise<void>(resolve => {
        const t = setTimeout(() => { this.setupWake = null; resolve(); }, 2000);
        this.setupWake = () => { clearTimeout(t); this.setupWake = null; resolve(); };
      });
    }
  }

  restartForEngine(now: boolean) {
    if (!now) {
      this.restartLater = true;
      if (this.s.firstRun) this.emit({ firstRun: { ...this.s.firstRun, restart: null } });
      this.composeUpgrade();
      return;
    }
    void (async () => {
      try {
        await ok(this.agent.POST('/api/device/restart'));
      } catch (e) {
        if (this.s.firstRun) this.emit({ firstRun: { ...this.s.firstRun, problem: errText(e) } });
        else { this.upgradeProblem = errText(e); this.composeUpgrade(); }
      }
    })();
  }

  firstRunNext() {
    const fr = this.s.firstRun;
    if (!fr) return;
    if (fr.step === 'code') {
      if (fr.busy) return;
      if (!fr.code) { void this.reissueFirstRunCode(fr.account ?? null); return; }
      // The user confirmed the code is kept: the agent counts the setup done, and the code leaves the state here.
      this.emit({ firstRun: { ...fr, busy: true, problem: null } });
      void (async () => {
        try {
          await ok(this.agent.POST('/api/device/recovery-code/kept', { body: { issue: this.codeIssue } }));
        } catch (e) {
          // Another window asked for a newer code: this one stopped working; the current one is shown instead.
          if (e instanceof ApiError && e.code === 'code-replaced') { await this.reissueFirstRunCode(fr.account ?? null); return; }
          this.emit({ firstRun: { ...fr, busy: false, problem: errText(e) } });
          return;
        }
        this.emit({ firstRun: null });
        await this.load();
      })();
    } else if (fr.step === 'pairing') {
      void this.agent.DELETE('/api/pairing').catch(() => {});
      this.emit({ firstRun: { ...fr, step: 'start', pairing: null } });
    }
  }
}

/** The recovery code as a text file or a printed page: the code, the account it recovers, and what it is for. */
export function recoveryText(code: string[], account?: string | null): string {
  return [
    'The Construct: recovery code', '', code.join('-'), '',
    ...(account ? [`Account: ${account}`, ''] : []),
    'With this code a new device restores this account\'s key vault and backups when no paired device is left.',
    'Keep it offline and private; anyone holding it can recover the account.', '',
  ].join('\n');
}

/** Prints text from a hidden frame of its own: nothing is downloaded, and the page itself is not printed. */
function printText(title: string, text: string) {
  const doc = globalThis.document;
  if (!doc) return;
  const frame = doc.createElement('iframe');
  frame.setAttribute('aria-hidden', 'true');
  frame.style.cssText = 'position:fixed;width:0;height:0;border:0;right:0;bottom:0';
  doc.body.appendChild(frame);
  const w = frame.contentWindow;
  if (!w) { frame.remove(); return; }
  const pre = w.document.createElement('pre');
  pre.textContent = text;
  pre.style.cssText = 'font:14px/1.6 monospace;white-space:pre-wrap;margin:24px';
  w.document.title = title;
  w.document.body.appendChild(pre);
  setTimeout(() => frame.remove(), 60_000);
  w.addEventListener('afterprint', () => frame.remove());
  w.focus();
  w.print();
}

/** Why a VS Code web switch did not reach the VM yet. */
function vscodeWebNote(problem: string | null | undefined, vm: string): string {
  switch (problem) {
    case 'vm-not-running': return `Saved; ${vm} starts VS Code web with it`;
    case 'not-installed': return `Saved; VS Code web is installed at ${vm}'s next reprovision`;
    case 'vm-unreachable': case 'vm-endpoint-unknown': return `Saved; ${vm} did not answer, it applies at its next start`;
    default: return `Saved; switching it in ${vm} failed, it applies at its next start`;
  }
}
