import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiBackend } from '../../src/backend/api/backend';
import { SseParser } from '../../src/backend/api/events';
import { codingAgents, consoleRoute, isIpv6, lifetimeSeconds, normalizeProxyUrl, problemText, proxySubmission, PROXY_URL_ERROR, spanText, toHostVmAdmin } from '../../src/backend/api/map';
import { activeJob, repairWhen, warnedJob } from '../../src/model/vm';
import { updateParts } from '../../src/model/update';

/* ApiBackend against hand-written agent and engine responses. The fake fetch routes on method and path,
   records every call, and answers 404 for anything it does not know. */

const BASE = 'http://127.0.0.1:5000';
const TOKEN = 'agent-token-secret';
const E1 = 'aaaaaaaaaaaa', E2 = 'bbbbbbbbbbbb';

type Reply = { status?: number; json?: unknown };
type Handler = (body: unknown, url: URL) => Reply | undefined | Promise<Reply | undefined>;
interface Call { method: string; path: string; query: string; body: unknown; auth: string | null }

function vmResponse(name: string, owner: string, extra: Record<string, unknown> = {}) {
  return {
    name, owner, cpu: 4, ramGb: 8, diskGb: 60, created: '2026-11-01T10:00:00Z', state: 'running', sshForwardPort: 2201, publicHost: 'host.test', deleting: false,
    idlePolicy: { timeoutMinutes: 30, action: 'save', maxTimeoutMinutes: 0, clamped: false }, forwards: [], kind: 'primary', parent: null, sharing: 'private', shared: false,
    resourceUsage: { observedAt: null, stale: false, state: null, cpuUsagePercent: 12, memoryAssignedBytes: 4 * 1024 ** 3, memoryDemandBytes: null, diskFileBytes: 20 * 1024 ** 3, uptimeSeconds: 1 },
    pendingCpu: null, pendingRamGb: null, ...extra,
  };
}

const job = (id: string, vm: string, state: string, kind = 'provision', progress: unknown[] = []) => ({
  id, kind, vmName: vm, state, created: '2026-11-13T10:00:00Z', finished: null, progress, result: null, error: state === 'failed' ? 'provision-steps-failed' : null, phase: null,
});

function world(opts: { registered?: boolean; unconfirmed?: boolean; engines?: { id: string; name: string; url: string }[]; requestPollMs?: number } = {}) {
  const calls: Call[] = [];
  const routes = new Map<string, Handler>();
  const on = (method: string, path: string, h: Handler | Reply) => routes.set(`${method} ${path}`, typeof h === 'function' ? h : () => h);
  const engines = (opts.engines ?? [{ id: E1, name: 'orchard', url: 'https://orchard.test:8443' }]).map(e => ({ ...e, pin: 'AB', engineId: 'x', enrolled: true, signedIn: false, store: e.id === E1 }));
  on('GET', '/api/health', { json: { status: 'ok', version: '3.1.0', pid: 1, startedAt: '2026-11-13T00:00:00Z' } });
  on('GET', '/api/state', { json: { device: { id: 'd1', name: 'laptop', account: 'acct1', registered: opts.registered ?? true, storeEngine: E1, protection: 'file', protectionWeak: true, recoveryUnconfirmed: opts.unconfirmed ?? false }, engines, pairing: null } });
  on('GET', '/api/update', { json: { version: '3.1.0', channel: 'stable', available: null, state: 'idle', error: null, installed: true, checkedAt: null } });
  on('GET', '/api/device/settings', { json: { channel: 'stable', autoUpdate: false, startWithOs: false } });
  on('GET', '/api/device/features', { json: { platform: 'linux', notifications: true, microphone: false, share: false, startWithOs: true, shell: false } });
  on('GET', '/api/device/ssh-key', { json: { publicKey: 'ssh-ed25519 AAAA device', path: '/home/u/.ssh/construct_ed25519' } });
  on('GET', '/api/update/everything', { json: { running: false, parts: [] } });
  on('GET', '/api/connections', { json: [] });
  on('GET', '/api/devices', { json: [{ id: 'd1', name: 'laptop', me: true, revoked: false, added: '2026-11-01T00:00:00Z', acknowledgedBy: [] }, { id: 'd2', name: 'phone', me: false, revoked: false, added: '2026-11-02T00:00:00Z', acknowledgedBy: [] }] });
  for (const e of engines) {
    const p = `/api/engines/${e.id}/api/v1`;
    on('GET', `${p}/whoami`, { json: { name: 'alex', kind: 'user', scheme: 'Device', known: true, role: e.id === E1 ? 'admin' : 'user', maxVms: 5, allowHostForwards: true } });
    on('GET', `${p}/health`, { json: { status: 'ok', schemaVersion: 1, schemaMinReadableBy: 0, apiFeatures: [], maintenance: null, commit: 'c'.repeat(40), packageVersion: '3.1.0' } });
    on('GET', `${p}/me/updates`, { json: { autoReprovision: false } });
    on('GET', `${p}/jobs`, { json: [] });
    on('GET', `${p}/host/capabilities`, { json: { backend: 'x', kind: e.id === E1 ? 'hyperv' : 'proxmox' } });
    on('GET', `${p}/vms`, { json: e.id === E1 ? [vmResponse('atlas', 'alex'), vmResponse('kai-box', 'kai')] : [vmResponse('harbor', 'alex')] });
    for (const vm of ['atlas', 'harbor']) {
      on('GET', `${p}/vms/${vm}/provision-status`, { json: { settingsChanged: vm === 'atlas', newerPayload: false, hardwareChanged: false, desiredHash: 'h', availableCommit: 'c'.repeat(40), applied: { commit: 'd'.repeat(40), payloadHash: null, desiredHash: 'g', channel: 'main', installedAt: '2026-11-01T10:00:00Z', reprovisionedAt: '2026-11-10T10:00:00Z', readAt: '2026-11-10T10:00:00Z', jobId: 'j0' }, pendingCpu: null, pendingRamGb: null } });
      on('GET', `${p}/vms/${vm}/update`, { json: { newerPayload: vm === 'harbor', availableCommit: 'c'.repeat(40), appliedCommit: 'd'.repeat(40), hostUpdate: null } });
      on('GET', `${p}/vms/${vm}/backups`, { json: { backups: [
        { id: 'b'.repeat(32), createdAt: '2026-11-12T03:00:00Z', trigger: 'scheduled', sizeBytes: 415e6, sha256: null, pinnedUntil: null, kind: 'host', pinned: false, protected: true, fileCount: 48230 },
        { id: 'c'.repeat(32), createdAt: '2026-11-13T03:00:00Z', trigger: 'manual', sizeBytes: 400e6, sha256: null, pinnedUntil: null, kind: 'host', pinned: false, protected: false, fileCount: null },
      ] } });
      on('GET', `${p}/vms/${vm}/desired`, { json: { desired: { projects: ['webshop'], settings: { vsCodeTunnel: 'true', gitUserName: 'Alex', aiTools: 'claude-code' } }, hash: 'h', updatedAt: null, updatedBy: null } });
      on('GET', `${p}/vms/${vm}/agents`, { json: { reportedAt: null, agents: [{ tool: 'claude', name: 'Claude Code', version: '2.1.0', latest: '2.2.0', updateAvailable: true }, { tool: 'codex', name: 'Codex', version: '0.9.0', latest: '0.9.0', updateAvailable: false }] } });
      on('GET', `${p}/vms/${vm}/backups/settings`, { json: { intervalHours: null, keep: null, effective: { enabled: true, intervalHours: 24, keep: 4 }, host: { enabled: true, intervalHours: 24, keep: 4, maxKeep: 10 } } });
    }
    if (e.id === E1) {
      on('GET', `${p}/users`, { json: [] });
      on('GET', `${p}/host/status`, { json: { health: { hypervisor: 'ok', database: 'ok', media: 'ok', inventory: 'ok' }, capacity: { ram: { totalBytes: 64 * 1024 ** 3, committedBytes: 16 * 1024 ** 3 }, cpu: { logical: 16, active: 8 }, volumes: [] }, capacityMode: 'observe' } });
      on('GET', `${p}/host/updates/status`, { json: { supportsAutoApply: true, installed: { commit: 'c'.repeat(40), packageVersion: '3.1.0', installedAt: null, source: 'x' }, current: null, history: [], recoveryRecord: null, latestKnown: null, version: '3.1.0', channel: 'main', auto: false, available: { version: '3.2.0', commit: 'e'.repeat(40) }, availableError: null, databaseCopy: null } });
      for (const r of ['media', 'audit']) on('GET', `${p}/${r}`, { json: [] });
      on('GET', `${p}/host/usage`, { json: { window: 'month', generatedAt: '', totals: { tokens: 0, costUsd: 0 }, byUser: [], byVm: [] } });
      on('GET', `${p}/host/config`, { json: { backups: { enabled: true, keep: 4, source: 'default', updatedAt: null } } });
      on('GET', `${p}/host/https`, { json: { certificate: null, directory: '', config: {}, names: { publicHost: '', example: '' }, listeners: [], warnings: [] } });
      on('GET', `${p}/host/windows`, { json: { keys: [], guests: [], machines: [] } });
      on('GET', `${p}/host/iso-catalog`, { json: { mode: 'prebuilt', source: { path: null, url: null, sha256Configured: false, present: true, sizeBytes: null }, current: null, entries: [{ fileName: 'construct-3.1.0.iso', sizeBytes: 3.2e9, isCurrent: true, builtAt: null, sidecarReadable: true }] } });
    }
  }
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(req.url);
    const text = req.body ? await req.text() : '';
    const body = text ? JSON.parse(text) : undefined;
    calls.push({ method: req.method, path: url.pathname, query: url.search, body, auth: req.headers.get('authorization') });
    const r = (await routes.get(`${req.method} ${url.pathname}`)?.(body, url)) ?? { status: 404, json: { title: 'not found', status: 404 } };
    const status = r.status ?? 200;
    return new Response(r.json === undefined || status === 204 ? null : JSON.stringify(r.json), { status, headers: { 'content-type': 'application/json' } });
  };
  const be = new ApiBackend({ base: BASE, token: TOKEN, fetch: fetch as typeof globalThis.fetch, pollMs: 0, events: false, requestPollMs: opts.requestPollMs });
  const settle = () => new Promise(r => setTimeout(r, 20));
  return { be, calls, on, settle };
}

const posts = (calls: Call[]) => calls.filter(c => c.method !== 'GET');

describe('ApiBackend', () => {
  it('assembles the state from the agent and each engine', async () => {
    const { be } = world({ engines: [{ id: E1, name: 'orchard', url: 'https://orchard.test:8443' }, { id: E2, name: 'lab', url: 'https://lab.test:8443' }] });
    await be.start();
    const s = be.snapshot();
    expect(s.version).toBe('3.1.0');
    expect(s.device.name).toBe('laptop');
    expect(s.firstRun).toBeNull();
    // Only the user's own primaries; another user's VM on a host they administer is host administration.
    expect(s.vms.map(v => v.name).sort()).toEqual(['atlas', 'harbor']);
    const atlas = s.vms.find(v => v.name === 'atlas')!;
    expect(atlas.hostId).toBe(E1);
    expect(atlas.changeWaits).toBe('Settings');
    expect(atlas.updateTo).toBeNull();
    expect(atlas.version).toBe('ddddddd');
    expect(atlas.usage).toEqual({ cpuPct: 12, memUsedGb: 4, diskUsedGb: 20 });
    expect(atlas.backups.map(b => [b.kind, b.protected, b.files])).toEqual([['Scheduled', true, 48230], ['Requested', false, null]]);
    expect(atlas.backupSchedule).toEqual({ everyH: 24, keep: 4 });
    const harbor = s.vms.find(v => v.name === 'harbor')!;
    expect(harbor.updateTo).toBe('3.1.0');
    const orchard = s.hosts.find(h => h.id === E1)!;
    expect(orchard.admin).toBe(true);
    expect(orchard.vms.map(v => v.name)).toEqual(['atlas', 'kai-box']);
    expect(orchard.updateTo).toBe('3.2.0');
    expect(orchard.capacity.ram).toEqual([16, 64]);
    expect(orchard.config[0]).toMatchObject({ name: 'backups', updated: 'default' });
    expect(JSON.parse(orchard.config[0].json)).toEqual({ enabled: true, keep: 4 });
    const lab = s.hosts.find(h => h.id === E2)!;
    expect(lab.admin).toBe(false);
    expect(lab.vms).toEqual([]);
    expect(updateParts(s).filter(p => p.to).map(p => p.name).sort()).toEqual(['harbor', 'orchard']);
    expect(s.devices.map(d => [d.name, d.me])).toEqual([['laptop', true], ['phone', false]]);
    expect(s.na).not.toContain('vault');
    expect(s.na).not.toContain('reinstall');
    expect(s.na).not.toContain('restore');
    expect(s.na).not.toContain('repair-chat');
    // Windows sign-in only on a device the agent reports as Windows; this one is Linux.
    expect(s.na).toContain('windows-sign-in');
    // Settings and projects from the desired state; agents from the guest's report.
    expect(atlas.settings.services).toMatchObject({ vscodeTunnel: true, vscodeWeb: true, mic: false });
    expect(atlas.settings.identity).toMatchObject({ gitName: 'Alex', gitEmail: '', keepCredentials: false });
    expect(atlas.settings.swap).toEqual({ sizeGb: 'auto' });
    expect(atlas.projectsOn).toEqual(['webshop']);
    expect(atlas.agents.map(a => [a.name, a.newer])).toEqual([['Claude Code', true], ['Codex', false]]);
    // Host facts: the kind from the capabilities, the ISO catalog, no LAN switch on a host that is not solo.
    expect(orchard.kind).toBe('Hyper-V');
    expect(lab.kind).toBe('Proxmox');
    expect(orchard.isos).toEqual([{ name: 'construct-3.1.0.iso', current: true, size: '3.2 GB' }]);
    expect(orchard.lan).toBeUndefined();
    expect(s.device.sshKey).toBe('ssh-ed25519 AAAA device');
    expect(s.device.can).toEqual({ mic: false, share: false, startWithOs: true });
  });

  it('keeps an engine that fails to its own host and shows the others', async () => {
    const { be, on } = world({ engines: [{ id: E1, name: 'orchard', url: 'https://orchard.test:8443' }, { id: E2, name: 'lab', url: 'https://lab.test:8443' }] });
    on('GET', `/api/engines/${E2}/api/v1/whoami`, { status: 502, json: { title: 'engine-unreachable', status: 502, code: 'engine-unreachable' } });
    await be.start();
    const s = be.snapshot();
    expect(s.vms.map(v => v.name)).toEqual(['atlas']);
    expect(s.hosts.find(h => h.id === E2)!.problem).toBe('engine-unreachable');
    expect(s.hosts.find(h => h.id === E1)!.problem).toBeNull();
  });

  it('keeps a failing route to its part of the VM', async () => {
    const { be, on } = world();
    on('GET', `/api/engines/${E1}/api/v1/vms/atlas/backups`, { status: 500, json: { title: 'backup store down', status: 500 } });
    await be.start();
    const atlas = be.snapshot().vms.find(v => v.name === 'atlas')!;
    expect(atlas.problems?.backups).toBe('backup store down');
    expect(atlas.changeWaits).toBe('Settings');
  });

  it('sends the token only as a header, never in a URL', async () => {
    const { be, calls } = world();
    await be.start();
    be.reprovision('atlas');
    await new Promise(r => setTimeout(r, 20));
    expect(calls.length).toBeGreaterThan(10);
    for (const c of calls) {
      expect(c.auth).toBe(`Bearer ${TOKEN}`);
      expect(c.path + c.query).not.toContain(TOKEN);
    }
  });

  it('starts a reprovision as a provision job on the VM\'s engine, sending defaults when the engine has none', async () => {
    const { be, calls, on, settle } = world({ engines: [{ id: E1, name: 'orchard', url: 'https://orchard.test:8443' }, { id: E2, name: 'lab', url: 'https://lab.test:8443' }] });
    let n = 0;
    on('POST', `/api/engines/${E2}/vms/harbor/jobs`, body => (++n === 1 ? { status: 409, json: { title: 'desired-state-missing', status: 409, code: 'desired-state-missing' } } : (expect(body).toMatchObject({ kind: 'provision', desired: { projects: [], settings: {} } }), { status: 202, json: { jobId: 'j9', kind: 'provision', replayed: false } })));
    on('GET', `/api/engines/${E2}/api/v1/jobs/j9`, { json: job('j9', 'harbor', 'running') });
    await be.start();
    be.reprovision('harbor');
    await settle();
    const p = posts(calls);
    expect(p.map(c => c.path)).toEqual([`/api/engines/${E2}/vms/harbor/jobs`, `/api/engines/${E2}/vms/harbor/jobs`]);
    expect(p[0].body).toMatchObject({ kind: 'provision' });
    expect((p[0].body as { desired?: unknown }).desired).toBeUndefined();
    expect((p[0].body as { requestId: string }).requestId).not.toBe((p[1].body as { requestId: string }).requestId);
    const j = activeJob(be.snapshot(), 'harbor')!;
    expect(j).toMatchObject({ kind: 'reprovision', state: 'running' });
  });

  it('updates a single coding agent through the single-agent route without reprovisioning', async () => {
    const { be, calls, on, settle } = world();
    on('POST', `/api/engines/${E1}/api/v1/vms/atlas/agents/codex/update`, { status: 202, json: { jobId: 'j7', kind: 'update-agents', replayed: false } });
    on('GET', `/api/engines/${E1}/api/v1/jobs/j7`, { json: job('j7', 'atlas', 'running', 'update-agents', [{ at: '', text: 'updating Codex', step: 'codex', state: 'running', percent: null }]) });
    await be.start();
    expect(be.snapshot().na).not.toContain('agent-update');
    be.updateAgents('atlas', 'codex');
    await settle();
    expect(posts(calls).map(c => c.path)).toEqual([`/api/engines/${E1}/api/v1/vms/atlas/agents/codex/update`]);
    expect(activeJob(be.snapshot(), 'atlas')).toMatchObject({ kind: 'update', state: 'running', step: 'Updating Codex' });
  });

  it('updates all behind coding agents through the update-all route without reprovisioning', async () => {
    const { be, calls, on, settle } = world();
    on('POST', `/api/engines/${E1}/api/v1/vms/atlas/agents/update`, { status: 202, json: { jobId: 'j7b', kind: 'update-agents', replayed: false } });
    on('GET', `/api/engines/${E1}/api/v1/jobs/j7b`, { json: job('j7b', 'atlas', 'running', 'update-agents', [{ at: '', text: 'updating Claude Code', step: 'claude', state: 'running', percent: null }]) });
    await be.start();
    be.updateAgents('atlas');
    await settle();
    expect(posts(calls).map(c => [c.path, c.body])).toEqual([[`/api/engines/${E1}/api/v1/vms/atlas/agents/update`, {}]]);
    expect(activeJob(be.snapshot(), 'atlas')).toMatchObject({ kind: 'update', state: 'running', step: 'Updating Claude Code' });
  });

  it('shows the engine\'s whole-job percentage with its sub-step, never going back, and a success with warnings', async () => {
    const { be, on, settle } = world();
    on('POST', `/api/engines/${E1}/vms/atlas/jobs`, { status: 202, json: { jobId: 'j8', kind: 'provision', replayed: false } });
    const at = (percent: number, label: string, step = 'provision') =>
      ({ json: { ...job('j8', 'atlas', 'running', 'provision', [{ at: '', text: 'x', step, state: 'running', percent: null }]), overall: { percent, label } } });
    on('GET', `/api/engines/${E1}/api/v1/jobs/j8`, at(41, 'Installing T3'));
    await be.start();
    be.reprovision('atlas');
    await settle();
    expect(activeJob(be.snapshot(), 'atlas')).toMatchObject({ step: 'Installing T3', pct: 41 });
    // An older engine's read, or one taken before the last, shows no lower percentage.
    on('GET', `/api/engines/${E1}/api/v1/jobs/j8`, { json: job('j8', 'atlas', 'running', 'provision', [{ at: '', text: 'x', step: 'copy', state: 'running', percent: null }]) });
    be.onEvent('job.progress', { seq: 1, type: 'job.progress', engine: E1, data: { id: 'j8', vm: 'atlas' } });
    await settle();
    expect(activeJob(be.snapshot(), 'atlas')).toMatchObject({ step: 'Copying', pct: 41 });
    const ended = { ...job('j8', 'atlas', 'succeeded'), warnings: ['Requesting project port forwards'] };
    on('GET', `/api/engines/${E1}/api/v1/jobs/j8`, { json: ended });
    on('GET', `/api/engines/${E1}/api/v1/jobs`, { json: [ended] });
    be.onEvent('job.ended', { seq: 2, type: 'job.ended', engine: E1, data: { id: 'j8', vm: 'atlas' } });
    await settle();
    expect(activeJob(be.snapshot(), 'atlas')).toBeNull();
    expect(warnedJob(be.snapshot(), 'atlas')).toMatchObject({ state: 'done', pct: 100, warnings: ['Requesting project port forwards'] });
  });

  it('names the start of a VM that is off, while it runs and when it was refused', async () => {
    const { be, on, settle } = world();
    on('POST', `/api/engines/${E1}/vms/atlas/jobs`, { status: 202, json: { jobId: 'j9', kind: 'provision', replayed: false } });
    on('GET', `/api/engines/${E1}/api/v1/jobs/j9`, { json: { ...job('j9', 'atlas', 'running', 'provision', [{ at: '', text: 'the VM is off; starting it first', step: 'start', state: 'running', percent: null }]), phase: 'start' } });
    await be.start();
    be.reprovision('atlas');
    await settle();
    expect(activeJob(be.snapshot(), 'atlas')).toMatchObject({ state: 'running', step: 'Starting the VM', pct: 0 });
    const refused = 'start-refused: The host has too little free memory to start the VM (8 GB needed, 2 GB free). Stop another VM, then retry.';
    const failed = { ...job('j9', 'atlas', 'failed', 'provision', [{ at: '', text: refused.slice(15), step: 'start', state: 'failed', percent: null }]), result: { failedStep: 'start', code: 'start-refused' }, error: refused };
    on('GET', `/api/engines/${E1}/api/v1/jobs/j9`, { json: failed });
    on('GET', `/api/engines/${E1}/api/v1/jobs`, { json: [failed] });
    be.onEvent('job.ended', { seq: 3, type: 'job.ended', engine: E1, data: { id: 'j9', vm: 'atlas' } });
    await settle();
    expect(activeJob(be.snapshot(), 'atlas')).toMatchObject({ state: 'failed', step: 'Starting the VM', error: refused });
  });

  it('shows a reprovision working at once, while the agent still gathers the clone credentials', async () => {
    // Finding 15: about five seconds passed between the click and any feedback.
    const { be, on, settle } = world();
    let answer: (r: Reply) => void = () => {};
    on('POST', `/api/engines/${E1}/vms/atlas/jobs`, () => new Promise<Reply>(r => { answer = r; }));
    on('GET', `/api/engines/${E1}/api/v1/jobs/j9`, { json: job('j9', 'atlas', 'running') });
    await be.start();
    be.reprovision('atlas');
    expect(activeJob(be.snapshot(), 'atlas')).toMatchObject({ kind: 'reprovision', state: 'running', step: 'Starting', pending: true });
    await settle();
    expect(activeJob(be.snapshot(), 'atlas')?.pending).toBe(true);
    answer({ status: 202, json: { jobId: 'j9', kind: 'provision', replayed: false } });
    await settle();
    const j = activeJob(be.snapshot(), 'atlas')!;
    expect(j).toMatchObject({ kind: 'reprovision', state: 'running' });
    expect(j.pending).toBeUndefined();
    expect(be.snapshot().jobs.filter(x => x.vmId === 'atlas')).toHaveLength(1);
  });

  it('shows the VM as it was when a start fails', async () => {
    const { be, on, settle } = world();
    on('POST', `/api/engines/${E1}/vms/atlas/jobs`, { status: 409, json: { title: 'busy', status: 409, code: 'busy' } });
    await be.start();
    be.reprovision('atlas');
    await settle();
    expect(activeJob(be.snapshot(), 'atlas')).toBeNull();
    expect(be.snapshot().notice?.text).toBe('busy');
  });

  it('copies a T3 Code pairing link for another machine; it is never opened', async () => {
    const { be, calls, on } = world();
    on('POST', `/api/connections/${E1}/atlas/t3-pairing`, { json: { pairUrl: 'https://orchard.test:2300/pair#token=one', links: [], scopes: 'standard' } });
    await be.start();
    expect(await be.t3Link('atlas')).toBe('https://orchard.test:2300/pair#token=one');
    expect(posts(calls).map(c => c.path)).toEqual([`/api/connections/${E1}/atlas/t3-pairing`]);
    expect(JSON.stringify(be.snapshot())).not.toContain('token=one');
  });

  it('puts a notice away through the agent, so every surface hides it, and follows the others\' dismissals', async () => {
    // Finding 45: a notice closed in the window stayed in the pop-out.
    const { be, calls, on, settle } = world();
    on('GET', `/api/engines/${E1}/api/v1/jobs`, { json: [job('f1', 'atlas', 'failed')] });
    on('GET', '/api/notices/dismissed', { json: [] });
    on('POST', '/api/notices/dismissed', b => ({ json: [(b as { key: string }).key] }));
    await be.start();
    await settle();
    const key = activeJob(be.snapshot(), 'atlas')!.id;
    be.dismissJob(key);
    expect(activeJob(be.snapshot(), 'atlas')).toBeNull();
    await settle();
    expect(posts(calls).filter(c => c.path === '/api/notices/dismissed').map(c => c.body)).toEqual([{ key }]);

    // The other surface: the same job, until the agent says it was put away.
    const other = world();
    other.on('GET', `/api/engines/${E1}/api/v1/jobs`, { json: [job('f1', 'atlas', 'failed')] });
    other.on('GET', '/api/notices/dismissed', { json: [] });
    await other.be.start();
    await other.settle();
    expect(activeJob(other.be.snapshot(), 'atlas')?.state).toBe('failed');
    other.on('GET', '/api/notices/dismissed', { json: [key] });
    other.be.onEvent('notices', { seq: 2, type: 'notices', engine: null, data: null });
    await other.settle();
    expect(activeJob(other.be.snapshot(), 'atlas')).toBeNull();
  });

  it('follows job progress and the end from the agent\'s events, reading the job again each time', async () => {
    const { be, on, settle } = world();
    on('POST', `/api/engines/${E1}/vms/atlas/jobs`, { status: 202, json: { jobId: 'j1', kind: 'provision', replayed: false } });
    on('GET', `/api/engines/${E1}/api/v1/jobs/j1`, { json: job('j1', 'atlas', 'queued') });
    await be.start();
    be.reprovision('atlas');
    await settle();
    on('GET', `/api/engines/${E1}/api/v1/jobs/j1`, { json: job('j1', 'atlas', 'running', 'provision', [{ at: '', text: 'copying', step: 'copy', state: 'running', percent: 30 }]) });
    be.onEvent('job.progress', { seq: 1, type: 'job.progress', engine: E1, data: { id: 'j1', vm: 'atlas' } });
    await settle();
    const j = activeJob(be.snapshot(), 'atlas')!;
    // Step 2 of 7, 30 % into it: the bar moves within the step's share.
    expect(j).toMatchObject({ state: 'running', step: 'Copying', stepIndex: 1, pct: 19 });
    expect(j.log).toEqual(['copying']);
    on('GET', `/api/engines/${E1}/api/v1/jobs/j1`, { json: job('j1', 'atlas', 'succeeded') });
    on('GET', `/api/engines/${E1}/api/v1/jobs`, { json: [job('j1', 'atlas', 'succeeded')] });
    be.onEvent('job.ended', { seq: 2, type: 'job.ended', engine: E1, data: { id: 'j1', vm: 'atlas' } });
    await settle();
    expect(activeJob(be.snapshot(), 'atlas')).toBeNull();
    expect(be.snapshot().jobs.at(-1)).toMatchObject({ state: 'done', pct: 100 });
    expect(be.snapshot().notice?.text).toBe('Reprovisioned atlas');
    await settle();
  });

  it('deletes the protected backup only with the engine\'s confirm flag', async () => {
    const { be, calls, on, settle } = world();
    on('DELETE', `/api/engines/${E1}/api/v1/vms/atlas/backups/${'b'.repeat(32)}`, { status: 204 });
    on('DELETE', `/api/engines/${E1}/api/v1/vms/atlas/backups/${'c'.repeat(32)}`, { status: 204 });
    await be.start();
    be.deleteBackup('atlas', 'b'.repeat(32));
    be.deleteBackup('atlas', 'c'.repeat(32));
    await settle();
    const d = calls.filter(c => c.method === 'DELETE');
    expect(d.map(c => c.query)).toEqual(['?confirm=true', '']);
  });

  it('pins, schedules and requests backups on the VM\'s engine', async () => {
    const { be, calls, on, settle } = world();
    on('POST', `/api/engines/${E1}/api/v1/vms/atlas/backups/${'c'.repeat(32)}/pin`, { status: 204 });
    on('PUT', `/api/engines/${E1}/api/v1/vms/atlas/backups/settings`, { json: {} });
    on('POST', `/api/engines/${E1}/api/v1/vms/atlas/backups/request`, { status: 202, json: { requestPending: true, trigger: 'manual' } });
    await be.start();
    be.pinBackup('atlas', 'c'.repeat(32), true);
    be.setBackupSchedule('atlas', { keep: 10 });
    be.backupNow('atlas');
    await settle();
    expect(posts(calls).map(c => [c.method, c.path.replace(`/api/engines/${E1}/api/v1/vms/atlas/backups`, ''), c.body])).toEqual([
      ['POST', `/${'c'.repeat(32)}/pin`, undefined], ['PUT', '/settings', { intervalHours: 24, keep: 10 }], ['POST', '/request', { trigger: 'manual' }],
    ]);
  });

  it('reports what the API does not offer and sends nothing', async () => {
    const { be, calls, settle } = world();
    await be.start();
    const before = calls.length;
    be.setVmPassword('atlas', 'secret');
    expect(be.snapshot().notice?.text).toBe('Not available yet');
    // The host pins the Ubuntu release, and the idle policy decides whether a VM starts with its host.
    be.saveSettings('atlas', { disk: { ubuntu: '22.04' } });
    expect(be.snapshot().notice?.text).toBe('The host sets the Ubuntu release (24.04 LTS)');
    be.saveSettings('atlas', { hw: { startWithHost: true } });
    be.reinstall('atlas', false, { mode: 'existing', backupId: 'f'.repeat(32) });
    be.saveBackupFile('atlas', 'f'.repeat(32));
    be.forgetScrubs(E1, 'atlas');
    be.exportRecoveryCode('file', []);
    be.takeBack('no-such-lease');
    be.closeForward('atlas', 'no-such-forward');
    be.retryHostJob(E1, 'no-such-job');
    be.setLanAccess(E1, true);
    await settle();
    expect(calls.length).toBe(before);
  });

  it('saves a VM\'s settings into its own desired state, keeping the fields the page does not show', async () => {
    const { be, calls, on, settle } = world({ engines: [{ id: E1, name: 'orchard', url: 'https://orchard.test:8443' }, { id: E2, name: 'lab', url: 'https://lab.test:8443' }] });
    const stored: unknown[] = [];
    on('PUT', `/api/engines/${E1}/api/v1/vms/atlas/desired`, b => { stored.push(b); return { json: { desired: b, hash: 'h2', updatedAt: null, updatedBy: null } }; });
    on('PUT', `/api/engines/${E2}/api/v1/vms/harbor/desired`, b => { stored.push(b); return { json: { desired: b, hash: 'h2', updatedAt: null, updatedBy: null } }; });
    await be.start();
    // The page shows no waiting change for harbor until its engine reports one.
    expect(be.snapshot().vms.find(v => v.name === 'harbor')!.changeWaits).toBeNull();
    on('GET', `/api/engines/${E2}/api/v1/vms/harbor/provision-status`, { json: { settingsChanged: true, newerPayload: false, hardwareChanged: false, desiredHash: 'h2', availableCommit: null, applied: null, pendingCpu: null, pendingRamGb: null } });
    be.saveSettings('harbor', { services: { smb: false }, identity: { gitEmail: ' alex@example.net ' } });
    await settle();
    be.setProjectOn('atlas', 'toolkit', true);
    await settle();
    be.setProjectOn('atlas', 'webshop', false);
    await settle();
    const puts = posts(calls).map(c => [c.method, c.path.replace(/\/api\/engines\/(\w+)\/api\/v1/, '$1')]);
    expect(puts).toEqual([['PUT', `${E2}/vms/harbor/desired`], ['PUT', `${E1}/vms/atlas/desired`], ['PUT', `${E1}/vms/atlas/desired`]]);
    expect(stored[0]).toEqual({ projects: ['webshop'], settings: { vsCodeTunnel: 'true', gitUserName: 'Alex', aiTools: 'claude-code', smbShare: 'false', gitEmail: 'alex@example.net' } });
    expect((stored[1] as { projects: string[] }).projects).toEqual(['webshop', 'toolkit']);
    expect((stored[1] as { settings: unknown }).settings).toEqual({ vsCodeTunnel: 'true', gitUserName: 'Alex', aiTools: 'claude-code' });
    expect((stored[2] as { projects: string[] }).projects).toEqual([]);
    // Nothing ran on the VM; the dot comes from the engine's provision-status.
    expect(calls.some(c => c.method === 'POST' && c.path.includes('/jobs'))).toBe(false);
    expect(be.snapshot().vms.find(v => v.name === 'harbor')!.changeWaits).toBe('Settings');
  });

  it('shows the coding agents a VM has and stores a switched one for the next reprovision', async () => {
    const { be, calls, on, settle } = world();
    let doc: Record<string, unknown> = { projects: [], settings: { gitUserName: 'Alex' } };
    on('GET', `/api/engines/${E1}/api/v1/vms/atlas/desired`, () => ({ json: { desired: doc, hash: 'h', updatedAt: null, updatedBy: null } }));
    on('PUT', `/api/engines/${E1}/api/v1/vms/atlas/desired`, b => { doc = b as Record<string, unknown>; return { json: { desired: b, hash: 'h2', updatedAt: null, updatedBy: null } }; });
    await be.start();
    // None chosen yet: the default ones.
    expect(be.snapshot().vms.find(v => v.name === 'atlas')!.settings.agents).toEqual({ 'claude-code': true, codex: true, opencode: true, antigravity: false });
    be.saveSettings('atlas', { agents: { antigravity: true } });
    await settle();
    expect(doc).toEqual({ projects: [], settings: { gitUserName: 'Alex' }, codingAgents: ['claude-code', 'codex', 'opencode', 'antigravity'] });
    be.saveSettings('atlas', { agents: { codex: false } });
    await settle();
    expect(doc.codingAgents).toEqual(['claude-code', 'opencode', 'antigravity']);
    expect(calls.some(c => c.method === 'POST' && c.path.includes('/jobs'))).toBe(false);
    expect(be.snapshot().notice?.text).toBe('Saved, applies at the next reprovision');
  });

  it('stores two quick changes of one VM one after the other, so neither is lost', async () => {
    const { be, on, settle } = world();
    let doc: Record<string, unknown> = { projects: ['webshop'], settings: { aiTools: 'claude-code' } };
    on('GET', `/api/engines/${E1}/api/v1/vms/atlas/desired`, () => ({ json: { desired: doc, hash: 'h', updatedAt: null, updatedBy: null } }));
    on('PUT', `/api/engines/${E1}/api/v1/vms/atlas/desired`, b => { doc = b as Record<string, unknown>; return { json: { desired: b, hash: 'h2', updatedAt: null, updatedBy: null } }; });
    await be.start();
    be.setProjectOn('atlas', 'toolkit', true);
    be.saveSettings('atlas', { services: { smb: false } });
    await settle();
    await settle();
    expect(doc).toEqual({ projects: ['webshop', 'toolkit'], settings: { aiTools: 'claude-code', smbShare: 'false' } });
  });

  it('stores the swap file size in the desired state, for the next reprovision', async () => {
    const { be, on, calls, settle } = world();
    on('GET', `/api/engines/${E1}/api/v1/vms/atlas/desired`, { json: { desired: { projects: [], settings: { swapSizeGb: '0', smbShare: 'true' } }, hash: 'h', updatedAt: null, updatedBy: null } });
    on('PUT', `/api/engines/${E1}/api/v1/vms/atlas/desired`, b => ({ json: { desired: b, hash: 'h2', updatedAt: null, updatedBy: null } }));
    await be.start();
    expect(be.snapshot().vms.find(v => v.name === 'atlas')!.settings.swap).toEqual({ sizeGb: '0' });
    be.saveSettings('atlas', { swap: { sizeGb: '16' } });
    await settle();
    expect(calls.find(c => c.method === 'PUT')!.body).toEqual({ projects: [], settings: { swapSizeGb: '16', smbShare: 'true' } });
    expect(be.snapshot().notice?.text).toBe('Saved, applies at the next reprovision');
  });

  it('labels an approval span exactly', () => {
    expect([7200, 900, 3700, 86400, 90].map(spanText)).toEqual(['2 h', '15 min', '1 h 1 min 40 s', '24 h', '1 min 30 s']);
  });

  it('shows a failing desired-state read on the Settings page only', async () => {
    const { be, on } = world();
    on('GET', `/api/engines/${E1}/api/v1/vms/atlas/desired`, { status: 500, json: { title: 'store down', status: 500 } });
    await be.start();
    const atlas = be.snapshot().vms.find(v => v.name === 'atlas')!;
    expect(atlas.problems).toEqual({ settings: 'store down' });
    expect(atlas.backups.length).toBe(2);
  });

  it('saves hardware and restarts only when asked to', async () => {
    const { be, calls, on, settle } = world();
    on('PUT', `/api/engines/${E1}/api/v1/vms/atlas/memory`, { json: {} });
    on('POST', `/api/engines/${E1}/api/v1/vms/atlas/lifecycle`, { status: 202, json: { jobId: 'r1' } });
    await be.start();
    be.saveSettings('atlas', { hw: { memGb: 16 } }, 'later');
    await settle();
    be.saveSettings('atlas', { hw: { memGb: 16 } }, 'now');
    await settle();
    expect(posts(calls).map(c => [c.method, c.path.split('/').at(-1), c.body])).toEqual([
      ['PUT', 'memory', { ramGb: 16 }], ['PUT', 'memory', { ramGb: 16 }], ['POST', 'lifecycle', { action: 'restart' }],
    ]);
  });

  it('updates one VM on its own engine, and everything per engine', async () => {
    const { be, calls, on, settle } = world({ engines: [{ id: E1, name: 'orchard', url: 'https://orchard.test:8443' }, { id: E2, name: 'lab', url: 'https://lab.test:8443' }] });
    on('POST', `/api/engines/${E2}/api/v1/vms/harbor/update`, () => {
      on('GET', `/api/engines/${E2}/api/v1/jobs`, { json: [job('u1', 'harbor', 'running')] });
      return { status: 202, json: { jobId: 'u1', hostUpdateId: null, hostJobId: null } };
    });
    on('GET', `/api/engines/${E2}/api/v1/jobs/u1`, { json: job('u1', 'harbor', 'running') });
    on('POST', `/api/engines/${E1}/api/v1/vms/atlas/update`, { status: 202, json: { jobId: null, hostUpdateId: 'x', hostJobId: 'h1' } });
    on('POST', `/api/engines/${E2}/api/v1/me/vms/reprovision`, { status: 202, json: { vms: ['harbor'] } });
    await be.start();
    be.updateVm('harbor');
    await settle();
    expect(activeJob(be.snapshot(), 'harbor')).toMatchObject({ kind: 'update', from: 'ddddddd', to: '3.1.0' });
    on('POST', '/api/update/everything', { status: 202, json: { running: true, parts: [
      { part: 'engine', engine: E1, name: 'orchard', state: 'running', detail: null }, { part: 'vms', engine: E1, name: 'orchard', state: 'pending', detail: null },
      { part: 'device', engine: null, name: 'This device', state: 'pending', detail: null },
    ] } });
    be.updateEverything();
    await settle();
    // "Only this VM" goes to the VM's engine; Update goes to the agent, which runs each part's own updater.
    expect(posts(calls).map(c => c.path)).toEqual([`/api/engines/${E2}/api/v1/vms/harbor/update`, '/api/update/everything']);
    expect(be.snapshot().everything).toEqual({ running: true, parts: [
      { part: 'engine', name: 'orchard', state: 'running', detail: null }, { part: 'vms', name: 'Your VMs on orchard', state: 'pending', detail: null },
      { part: 'device', name: 'This device', state: 'pending', detail: null },
    ] });
    // The agent announces each part's change; the page reads the run again.
    on('GET', '/api/update/everything', { json: { running: false, parts: [{ part: 'engine', engine: E1, name: 'orchard', state: 'failed', detail: 'The host update failed.' }] } });
    be.onEvent('update', { seq: 9, type: 'update', engine: null, data: null });
    await settle();
    expect(be.snapshot().everything!.parts[0]).toEqual({ part: 'engine', name: 'orchard', state: 'failed', detail: 'The host update failed.' });
  });

  it('approves a pairing by the code the new device shows', async () => {
    const { be, calls, on, settle } = world();
    on('GET', '/api/pairing/requests/p-123', { json: { pairingId: 'p-123', name: 'tablet', words: ['one', 'two'], publicKey: 'PK', expiresAt: '' } });
    on('POST', '/api/pairing/requests/p-123/approve', { status: 204 });
    await be.start();
    be.startPairing();
    expect(be.snapshot().pairing).toEqual({ state: 'code' });
    be.enterPairingCode(' p-123 ');
    await settle();
    expect(be.snapshot().pairing).toEqual({ state: 'confirm', words: ['one', 'two'], deviceName: 'tablet' });
    be.confirmPairing(true);
    await settle();
    expect(posts(calls).map(c => [c.path, c.body])).toEqual([['/api/pairing/requests/p-123/approve', { publicKey: 'PK' }]]);
    expect(be.snapshot().pairing).toEqual({ state: 'done', deviceName: 'tablet' });
  });

  it('revokes a device and lists which engines confirmed', async () => {
    const { be, on, settle } = world();
    on('DELETE', '/api/devices/d2', { json: { deviceId: 'd2', engines: [{ id: E1, name: 'orchard', confirmed: true }] } });
    await be.start();
    be.revokeDevice('d1');
    be.revokeDevice('d2');
    await settle();
    expect(be.snapshot().revocation).toEqual({ deviceId: 'd2', deviceName: 'phone', hosts: [{ name: 'orchard', confirmed: true }], rotate: [] });
  });

  it('lists, pairs (with proxy-preferred T3 link), and revokes phone approvers per host', async () => {
    const { be, calls, on, settle } = world();
    const t1 = Date.UTC(2026, 10, 1, 10, 0);
    const t2 = Date.UTC(2026, 10, 2, 12, 30);
    let phoneList: { id: string; label: string; createdAt: number; lastUsedAt: number | null }[] = [
      { id: 'ph1', label: 'Pixel', createdAt: t1, lastUsedAt: t2 },
    ];
    on('GET', `/api/engines/${E1}/api/v1/vault/devices`, () => ({
      json: { webUrl: 'https://vault.example:8444', webUrlSource: 'config', devices: phoneList },
    }));
    on('POST', `/api/connections/${E1}/atlas/t3-pairing`, {
      json: {
        pairUrl: 'https://orchard.test:2300/pair#token=fwd',
        links: [
          { kind: 'proxy', pairUrl: 'https://t3.example:8443/pair#token=prox' },
          { kind: 'forwarded', pairUrl: 'https://orchard.test:2300/pair#token=fwd' },
        ],
        scopes: 'administrative',
      },
    });
    on('POST', `/api/engines/${E1}/api/v1/vault/devices`, () => {
      phoneList = [...phoneList, { id: 'ph2', label: 'Work Phone', createdAt: t2, lastUsedAt: null }];
      return { json: { id: 'ph2', token: 'dev-secret', webUrl: 'https://vault.example:8444', webUrlSource: 'config' } };
    });
    on('DELETE', `/api/engines/${E1}/api/v1/vault/devices/ph1`, () => {
      phoneList = phoneList.filter(p => p.id !== 'ph1');
      return { status: 204 };
    });

    await be.start();
    expect(be.snapshot().phoneApprovers).toEqual([
      { id: 'ph1', hostId: E1, hostName: 'orchard', label: 'Pixel', added: '2026-11-01', seen: '2026-11-02 12:30' },
    ]);

    const atlasId = be.snapshot().vms.find(v => v.name === 'atlas')!.id;
    const paired = await be.pairPhone(E1, 'Work Phone', atlasId);
    expect(paired.url).toBe('https://vault.example:8444/vault/pair#token=dev-secret&next=' + encodeURIComponent('https://t3.example:8443/pair#token=prox'));
    expect(paired.vmName).toBe('atlas');
    expect(paired.note).toBeUndefined();
    expect(posts(calls).map(c => c.path)).toEqual([
      `/api/connections/${E1}/atlas/t3-pairing`,
      `/api/engines/${E1}/api/v1/vault/devices`,
    ]);
    expect(be.snapshot().phoneApprovers.map(p => p.label)).toEqual(['Pixel', 'Work Phone']);

    // Without a VM: skips t3-pairing and notes a self-signed default address.
    on('POST', `/api/engines/${E1}/api/v1/vault/devices`, {
      json: { id: 'ph3', token: 'only-vault', webUrl: 'https://orchard.test:7462', webUrlSource: 'default' },
    });
    const vaultOnly = await be.pairPhone(E1, 'Backup Phone', null);
    expect(vaultOnly.url).toBe('https://orchard.test:7462/vault/pair#token=only-vault');
    expect(vaultOnly.vmName).toBeNull();
    expect(vaultOnly.note).toMatch(/self-signed/i);

    // If t3-pairing fails, no vault device is minted.
    const before = posts(calls).length;
    on('POST', `/api/connections/${E1}/atlas/t3-pairing`, { status: 409, json: { title: 'VM is off' } });
    await expect(be.pairPhone(E1, 'Should Not Mint', atlasId)).rejects.toThrow('VM is off');
    expect(posts(calls).slice(before).map(c => c.path)).toEqual([`/api/connections/${E1}/atlas/t3-pairing`]);

    // Revoking removes the phone from the list.
    be.revokePhone(E1, 'ph1');
    await settle();
    expect(be.snapshot().phoneApprovers.map(p => p.id)).toEqual(['ph2']);
  });

  it('runs the first run: setup shows the recovery code once', async () => {
    const { be, calls, on, settle } = world({ registered: false, engines: [] });
    on('GET', '/api/engines/local', { json: { url: 'https://127.0.0.1:7462', pin: 'P1', status: 'ok', known: null } });
    on('POST', '/api/engines/probe', { json: { url: 'https://127.0.0.1:7462', pin: 'P1', status: 'ok', known: null } });
    on('POST', '/api/engines', { json: { id: E1, name: 'pc', url: 'https://127.0.0.1:7462', pin: 'P1', engineId: null, enrolled: false, signedIn: true, store: false } });
    on('POST', '/api/device/setup', { json: { recoveryCode: 'ABCD-EFGH-JKMN', issue: 1 } });
    await be.start();
    expect(be.snapshot().firstRun).toMatchObject({ step: 'start', localAddress: 'https://127.0.0.1:7462' });
    expect(be.snapshot().vms).toEqual([]);
    // The engine on this machine needs no confirmed fingerprint: the agent's own probe of it is taken.
    be.firstRunStart({ how: 'setup', address: 'https://127.0.0.1:7462', deviceName: 'laptop', token: 'user-token' });
    await settle();
    expect(posts(calls).map(c => [c.path, c.body])).toEqual([
      ['/api/engines', { address: 'https://127.0.0.1:7462', pin: 'P1', userToken: 'user-token', windowsSignIn: false }],
      ['/api/device/setup', { engine: E1, deviceName: 'laptop' }],
    ]);
    expect(be.snapshot().firstRun).toMatchObject({ step: 'code', code: ['ABCD', 'EFGH', 'JKMN'], account: 'acct1' });
    on('GET', '/api/state', { json: { device: { id: 'd1', name: 'laptop', account: 'acct1', registered: true, storeEngine: E1, protection: 'file', protectionWeak: true, recoveryUnconfirmed: false }, engines: [], pairing: null } });
    on('POST', '/api/device/recovery-code/kept', { status: 204 });
    be.firstRunNext();
    await settle();
    expect(posts(calls).at(-1)).toMatchObject({ path: '/api/device/recovery-code/kept', body: { issue: 1 } });
    expect(be.snapshot().firstRun).toBeNull();
    expect(JSON.stringify(be.snapshot())).not.toContain('EFGH');
  });

  it('shows a newly issued code after a reload before the first run\'s code was confirmed, and keeps it until the agent took the confirm', async () => {
    const { be, calls, on, settle } = world({ unconfirmed: true });
    on('POST', '/api/device/recovery-code/again', { json: { recoveryCode: 'WXYZ-QRST', issue: 2 } });
    await be.start();
    expect(posts(calls).map(c => c.path)).toEqual(['/api/device/recovery-code/again']);
    expect(be.snapshot().firstRun).toMatchObject({ step: 'code', code: ['WXYZ', 'QRST'], account: 'acct1' });
    // The normal screens wait.
    expect(calls.some(c => c.path.startsWith('/api/engines/'))).toBe(false);
    // An event in between issues no second code.
    be.onEvent('agent', { seq: 1, type: 'agent', engine: null, data: null });
    await settle();
    expect(posts(calls).map(c => c.path)).toEqual(['/api/device/recovery-code/again']);
    // The confirm fails: the code stays with the error.
    on('POST', '/api/device/recovery-code/kept', { status: 500, json: { title: 'The agent could not save it' } });
    be.firstRunNext();
    await settle();
    expect(be.snapshot().firstRun).toMatchObject({ step: 'code', code: ['WXYZ', 'QRST'], problem: 'The agent could not save it' });
    on('POST', '/api/device/recovery-code/kept', { status: 204 });
    on('GET', '/api/state', { json: { device: { id: 'd1', name: 'laptop', account: 'acct1', registered: true, storeEngine: E1, protection: 'file', protectionWeak: true, recoveryUnconfirmed: false }, engines: [{ id: E1, name: 'orchard', url: 'https://orchard.test:8443', pin: 'AB', engineId: 'x', enrolled: true, signedIn: false, store: true }], pairing: null } });
    be.firstRunNext();
    await settle();
    await settle();
    expect(be.snapshot().firstRun).toBeNull();
    expect(be.snapshot().vms.map(v => v.name)).toContain('atlas');
    expect(JSON.stringify(be.snapshot())).not.toContain('QRST');
    expect(calls.every(c => !c.query.includes('WXYZ'))).toBe(true);
  });

  it('keeps the first run until the recovery code was shown, when the agent reports the new identity first', async () => {
    const { be, on, settle } = world({ registered: false, engines: [] });
    on('POST', '/api/engines/probe', { json: { url: 'https://orchard.test:8443', pin: 'P', status: 'ok', known: null } });
    on('POST', '/api/engines', { json: { id: E1, name: 'orchard', url: 'https://orchard.test:8443', pin: 'P', engineId: null, enrolled: false, signedIn: true, store: false } });
    on('POST', '/api/device/setup', () => {
      on('GET', '/api/state', { json: { device: { id: 'd1', name: 'laptop', account: 'acct1', registered: true, storeEngine: E1, protection: 'file', protectionWeak: true }, engines: [], pairing: null } });
      be.onEvent('agent', { seq: 1, type: 'agent', engine: null, data: null });
      return { json: { recoveryCode: 'ABCD-EFGH', issue: 1 } };
    });
    await be.start();
    be.firstRunStart({ how: 'setup', address: 'https://orchard.test:8443', deviceName: 'laptop', token: 't', pin: 'P' });
    await settle();
    await settle();
    expect(be.snapshot().firstRun).toMatchObject({ step: 'code', code: ['ABCD', 'EFGH'] });
  });

  it('pairs as a new device and closes the first run when the pairing is done', async () => {
    const { be, calls, on, settle } = world({ registered: false, engines: [] });
    on('POST', '/api/engines/probe', { json: { url: 'https://orchard.test:8443', pin: 'P', status: 'ok', known: E1 } });
    on('POST', '/api/pairing', { json: { pairingId: 'p-9', state: 'waiting', words: ['a', 'b'], expiresAt: '2026-11-13T10:10:00Z', storeUrl: '', storePin: '', problem: null } });
    await be.start();
    be.firstRunStart({ how: 'pair', address: 'https://orchard.test:8443', deviceName: 'tablet' });
    await settle();
    expect(posts(calls).map(c => c.path)).toEqual(['/api/engines/probe', '/api/pairing']);
    expect(be.snapshot().firstRun).toMatchObject({ step: 'pairing', pairing: { code: 'p-9', words: ['a', 'b'] } });
    be.onEvent('pairing', { seq: 3, type: 'pairing', engine: null, data: { state: 'done' } });
    expect(be.snapshot().firstRun).toBeNull();
    await settle();
  });

  it('says on the create page why a create did not start, and sends nothing when the host has no memory for a VM', async () => {
    const { be, calls, on, settle } = world();
    on('POST', '/api/engines/probe', { json: { url: 'https://lab.test:8443', pin: 'P2', status: 'ok', known: null } });
    on('POST', '/api/engines', { json: { id: E2, name: 'lab', url: 'https://lab.test:8443', pin: 'P2', engineId: null, enrolled: true, signedIn: true, store: false } });
    // A host whose free memory fits no VM recommends nothing.
    on('GET', `/api/engines/${E2}/api/v1/vm-defaults`, { json: { hostLogicalCpus: 4, maximumCpus: 4, recommendedCpus: 4, maximumRamGb: 0, recommendedRamGb: 0, recommendedDiskGb: 50 } });
    await be.start();
    be.createVm({ where: 'remote', name: 'quill', hostAddress: 'https://lab.test:8443', signIn: 'token', token: 'tok', pin: 'p2' });
    await settle();
    expect(be.snapshot().createError).toBe('The host has too little free memory for a VM');
    expect(posts(calls).filter(c => c.path.endsWith('/vms'))).toEqual([]);

    // The engine's own refusal shows there too, in its words; the next create clears it.
    on('GET', `/api/engines/${E2}/api/v1/vm-defaults`, { json: { hostLogicalCpus: 4, maximumCpus: 4, recommendedCpus: 4, maximumRamGb: 8, recommendedRamGb: 4, recommendedDiskGb: 50 } });
    on('POST', `/api/engines/${E2}/vms`, { status: 409, json: { title: 'Conflict', status: 409, detail: 'A VM named quill exists.' } });
    be.createVm({ where: 'remote', name: 'quill', hostAddress: 'https://lab.test:8443', signIn: 'token', token: 'tok', pin: 'p2' });
    expect(be.snapshot().createError).toBeNull();
    await settle();
    expect(be.snapshot().createError).toBe('A VM named quill exists.');
  });

  it('creates a VM on a pasted host with its token and settings in one request through the agent; the engine provisions it', async () => {
    const { be, calls, on, settle } = world();
    on('POST', '/api/engines/probe', { json: { url: 'https://lab.test:8443', pin: 'P2', status: 'ok', known: null } });
    on('POST', '/api/engines', { json: { id: E2, name: 'lab', url: 'https://lab.test:8443', pin: 'P2', engineId: null, enrolled: true, signedIn: true, store: false } });
    on('GET', `/api/engines/${E2}/api/v1/vm-defaults`, { json: { hostLogicalCpus: 8, maximumCpus: 8, recommendedCpus: 8, maximumRamGb: 16, recommendedRamGb: 8, recommendedDiskGb: 64 } });
    on('POST', `/api/engines/${E2}/vms`, { status: 202, json: { jobId: 'c1', nested: false, nestedFromHostDefault: true, ignoredOptions: [], hostsWithoutCredential: [] } });
    on('GET', `/api/engines/${E2}/api/v1/whoami`, { json: { name: 'alex', kind: 'user', scheme: 'Device', known: true, role: 'user' } });
    on('GET', `/api/engines/${E2}/api/v1/vms`, { json: [vmResponse('quill', 'alex')] });
    on('GET', `/api/engines/${E2}/api/v1/jobs/c1`, { json: job('c1', 'quill', 'running', 'create-vm') });
    on('POST', `/api/engines/${E2}/vms/quill/jobs`, { status: 202, json: { jobId: 'p1', kind: 'provision', replayed: false } });
    on('GET', `/api/engines/${E2}/api/v1/jobs/p1`, { json: job('p1', 'quill', 'running') });
    await be.start();
    expect(be.createVm({ where: 'remote', name: 'quill', hostAddress: 'https://lab.test:8443', signIn: 'windows' })).toBeNull();
    expect(be.createVm({ where: 'remote', name: 'quill', hostAddress: 'https://lab.test:8443', signIn: 'token', token: 'tok', pin: 'p2' })).toBe('quill');
    await settle();
    expect(activeJob(be.snapshot(), 'quill')).toMatchObject({ kind: 'create', state: 'running' });
    on('GET', `/api/engines/${E2}/api/v1/jobs/c1`, { json: job('c1', 'quill', 'succeeded', 'create-vm') });
    be.onEvent('job.ended', { seq: 4, type: 'job.ended', engine: E2, data: { id: 'c1', vm: 'quill' } });
    await settle();
    expect(posts(calls).map(c => [c.path, c.body])).toEqual([
      ['/api/engines/probe', { address: 'https://lab.test:8443' }],
      ['/api/engines', { address: 'https://lab.test:8443', pin: 'p2', userToken: 'tok', windowsSignIn: false }],
      [`/api/engines/${E2}/vms`, { name: 'quill', ramGb: 8, diskGb: 64, desired: { projects: [], settings: { t3Code: 'true', t3CodePatched: 'true' }, codingAgents: ['claude-code', 'codex', 'opencode'] } }],
    ]);
    expect(be.snapshot().notice?.text).toBe('Created quill');
  });

  it('creates a VM with the coding agents chosen on the create page', async () => {
    const { be, calls, on, settle } = world();
    on('POST', '/api/engines/probe', { json: { url: 'https://orchard.test:8443', pin: 'AB', status: 'ok', known: E1 } });
    on('GET', `/api/engines/${E1}/api/v1/vm-defaults`, { json: { hostLogicalCpus: 8, maximumCpus: 8, recommendedCpus: 8, maximumRamGb: 16, recommendedRamGb: 8, recommendedDiskGb: 64 } });
    on('POST', `/api/engines/${E1}/vms`, { status: 202, json: { jobId: 'c2', nested: false, nestedFromHostDefault: true, ignoredOptions: [], hostsWithoutCredential: [] } });
    on('GET', `/api/engines/${E1}/api/v1/jobs/c2`, { json: job('c2', 'quill', 'running', 'create-vm') });
    await be.start();
    expect(be.createVm({ where: 'remote', name: 'quill', hostAddress: 'https://orchard.test:8443', signIn: 'token', agents: ['claude-code', 'antigravity'] })).toBe('quill');
    await settle();
    const create = posts(calls).find(c => c.path === `/api/engines/${E1}/vms`)!;
    expect((create.body as { desired: unknown }).desired).toEqual({ projects: [], settings: { t3Code: 'true', t3CodePatched: 'true' }, codingAgents: ['claude-code', 'antigravity'] });
  });

  it('adds a user and hands out the first token once', async () => {
    const { be, calls, on, settle } = world();
    on('POST', `/api/engines/${E1}/api/v1/users`, { status: 201, json: { name: 'kai', role: 'user', maxVms: 1, allowHostForwards: false, created: '' } });
    on('POST', `/api/engines/${E1}/api/v1/users/kai/tokens`, { status: 201, json: { id: 't1', label: 'first client', token: 'cst_secret', created: '' } });
    await be.start();
    be.addUser(E1, { name: 'kai', role: 'user', maxVms: 1, hostForwards: 'refused' });
    await settle();
    expect(posts(calls)[0].body).toEqual({ name: 'kai', role: 'user', maxVms: 1, allowHostForwards: false });
    expect(be.snapshot().handout).toEqual({ hostId: E1, user: 'kai', address: 'https://orchard.test:8443', token: 'cst_secret' });
    be.closeHandout();
    expect(be.snapshot().handout).toBeNull();
  });
});

describe('codingAgents', () => {
  it('reads the list, else the VM\'s own AI_TOOLS, else the defaults, as the engine does', () => {
    expect(codingAgents({ projects: [], settings: { aiTools: 'claude-code' }, codingAgents: ['codex'] })).toEqual(['codex']);
    expect(codingAgents({ projects: [], settings: { aiTools: "'claude-code,t3code,claude-code'" } })).toEqual(['claude-code']);
    expect(codingAgents({ projects: [], settings: { aiTools: 'none' } })).toEqual([]);
    expect(codingAgents({ projects: [], settings: {} })).toEqual(['claude-code', 'codex', 'opencode']);
    expect(codingAgents(null)).toEqual(['claude-code', 'codex', 'opencode']);
  });
});

describe('ApiBackend host administration', () => {
  it('reads update rows, sharing and Windows guests as the engine reports them', async () => {
    const { be, on } = world();
    const p = `/api/engines/${E1}/api/v1`;
    const row = (state: string) => ({ updateId: state, commit: 'e'.repeat(40), state, phase: null, phases: [], started: '2026-11-10T10:00:00Z', finished: null, error: null, blockingJobs: [] });
    on('GET', `${p}/host/updates/status`, { json: { supportsAutoApply: true, installed: { commit: 'c'.repeat(40), packageVersion: '3.1.0', installedAt: null, source: 'x' },
      current: row('succeeded'), history: [row('succeeded'), row('rolledBack'), row('applyFailed'), row('draining')], recoveryRecord: null, latestKnown: null, version: '3.1.0', channel: 'main', auto: false, available: null, availableError: null, databaseCopy: null } });
    on('GET', `${p}/vms`, { json: [vmResponse('atlas', 'alex'), vmResponse('kid', 'kai', { kind: 'child', parent: 'x', sharing: 'host', shared: false })] });
    on('GET', `${p}/host/windows`, { json: { keys: [{ id: 'k1', product: 'Windows 11', edition: 'Pro', kind: 'kms-client', partialKey: 'ABCDE', used: 1 }], machines: [],
      guests: [{ vmName: 'win', incarnation: 'old', keyId: 'k1', released: true, stage: 'done', activation: 'activated' }, { vmName: 'win', incarnation: 'new', keyId: null, stage: 'installing', activation: 'not-activated' }] } });
    await be.start();
    const h = be.snapshot().hosts[0];
    expect(h.updating).toBe(false);
    expect(h.updates.map(u => u.state)).toEqual(['done', 'rolled back', 'failed', 'running']);
    expect(h.vms.find(v => v.name === 'kid')!.shared).toBe(true);
    expect(h.winGuests).toEqual([{ name: 'win', stage: 'installing', activation: 'not activated', keyId: null, incarnation: 'new' }]);
    expect(h.winKeys[0]).toMatchObject({ kind: 'KMS', held: false });
  });

  it('deletes a primary with children only when the engine lists the children the admin confirmed', async () => {
    const { be, calls, on, settle } = world();
    const p = `/api/engines/${E1}/api/v1`;
    on('GET', `${p}/vms`, { json: [vmResponse('atlas', 'alex'), vmResponse('kid', 'alex', { kind: 'child', parent: 'atlas' })] });
    on('DELETE', `${p}/vms/atlas`, body => body
      ? { status: 202, json: { jobId: 'd1' } }
      : { status: 409, json: { title: 'cascade-confirmation-required', status: 409, code: 'cascade-confirmation-required', children: [{ name: 'kid' }], cascadeToken: 'tok' } });
    await be.start();
    be.hostVmAction(E1, 'atlas', 'delete');
    await settle();
    expect(calls.filter(c => c.method === 'DELETE').map(c => c.body)).toEqual([undefined, { cascade: { token: 'tok' } }]);
    on('DELETE', `${p}/vms/atlas`, body => body ? { status: 202, json: { jobId: 'd1' } }
      : { status: 409, json: { title: 'x', status: 409, code: 'cascade-confirmation-required', children: [{ name: 'kid' }, { name: 'other' }], cascadeToken: 'tok' } });
    const before = calls.filter(c => c.method === 'DELETE').length;
    be.hostVmAction(E1, 'atlas', 'delete');
    await settle();
    expect(calls.filter(c => c.method === 'DELETE').length).toBe(before + 1);
    expect(be.snapshot().notice?.text).toContain('changed');
  });

  it('shuts down and starts a child VM from the primary overview and clears transit on error', async () => {
    const { be, calls, on, settle } = world();
    const p = `/api/engines/${E1}/api/v1`;
    on('GET', `${p}/vms`, { json: [vmResponse('atlas', 'alex'), vmResponse('kid', 'alex', { kind: 'child', parent: 'atlas', state: 'running' })] });
    on('POST', `${p}/vms/kid/lifecycle`, { status: 202, json: { jobId: 'lc1' } });
    await be.start();
    expect(be.snapshot().vms[0].children).toEqual([expect.objectContaining({ name: 'kid', power: 'on' })]);

    be.childPower('atlas', 'kid', false);
    expect(be.snapshot().vms[0].children[0].power).toBe('stopping');
    on('GET', `${p}/vms`, { json: [vmResponse('atlas', 'alex'), vmResponse('kid', 'alex', { kind: 'child', parent: 'atlas', state: 'off' })] });
    await settle();
    expect(calls.filter(c => c.path === `${p}/vms/kid/lifecycle`).map(c => c.body)).toEqual([{ action: 'shutdown' }]);
    expect(be.snapshot().vms[0].children[0].power).toBe('off');

    be.childPower('atlas', 'kid', true);
    expect(be.snapshot().vms[0].children[0].power).toBe('starting');
    on('POST', `${p}/vms/kid/lifecycle`, { status: 200, json: { state: 'running' } });
    on('GET', `${p}/vms`, { json: [vmResponse('atlas', 'alex'), vmResponse('kid', 'alex', { kind: 'child', parent: 'atlas', state: 'running' })] });
    await settle();
    expect(calls.filter(c => c.path === `${p}/vms/kid/lifecycle`).map(c => c.body)).toEqual([
      { action: 'shutdown' },
      { action: 'start', lifetime: '12h' },
    ]);
    expect(be.snapshot().vms[0].children[0].power).toBe('on');

    on('POST', `${p}/vms/kid/lifecycle`, { status: 409, json: { title: 'VM operation refused: operation in progress.', status: 409, code: 'operation-in-progress' } });
    be.childPower('atlas', 'kid', false);
    expect(be.snapshot().vms[0].children[0].power).toBe('stopping');
    await settle();
    expect(be.snapshot().vms[0].children[0].power).toBe('on');
  });

  it('shutting down a primary VM cascades to non-shared running children and spares shared or stopped ones', async () => {
    const { be, calls, on, settle } = world();
    const p = `/api/engines/${E1}/api/v1`;
    on('GET', `${p}/vms`, {
      json: [
        vmResponse('atlas', 'alex', { state: 'running' }),
        vmResponse('priv-kid', 'alex', { kind: 'child', parent: 'atlas', state: 'running', sharing: 'private' }),
        vmResponse('shared-kid', 'alex', { kind: 'child', parent: 'atlas', state: 'running', sharing: 'host' }),
        vmResponse('off-kid', 'alex', { kind: 'child', parent: 'atlas', state: 'off', sharing: 'private' }),
      ],
    });
    on('POST', `${p}/vms/atlas/lifecycle`, { status: 202, json: { jobId: 'lc-p' } });
    on('POST', `${p}/vms/priv-kid/lifecycle`, { status: 202, json: { jobId: 'lc-c' } });
    await be.start();

    be.power('atlas', false);
    const snap = be.snapshot().vms[0];
    expect(snap.power).toBe('stopping');
    expect(snap.children.find(c => c.name === 'priv-kid')!.power).toBe('stopping');
    expect(snap.children.find(c => c.name === 'shared-kid')!.power).toBe('on');
    expect(snap.children.find(c => c.name === 'off-kid')!.power).toBe('off');

    on('GET', `${p}/vms`, {
      json: [
        vmResponse('atlas', 'alex', { state: 'off' }),
        vmResponse('priv-kid', 'alex', { kind: 'child', parent: 'atlas', state: 'off', sharing: 'private' }),
        vmResponse('shared-kid', 'alex', { kind: 'child', parent: 'atlas', state: 'running', sharing: 'host' }),
        vmResponse('off-kid', 'alex', { kind: 'child', parent: 'atlas', state: 'off', sharing: 'private' }),
      ],
    });
    await settle();
    expect(calls.filter(c => c.path.endsWith('/lifecycle')).map(c => [c.path.replace(`${p}/vms/`, ''), c.body])).toEqual([
      ['atlas/lifecycle', { action: 'shutdown' }],
      ['priv-kid/lifecycle', { action: 'shutdown' }],
    ]);
    const after = be.snapshot().vms[0];
    expect(after.power).toBe('off');
    expect(after.children.find(c => c.name === 'priv-kid')!.power).toBe('off');
    expect(after.children.find(c => c.name === 'shared-kid')!.power).toBe('on');
  });

  it('offers the one-time auto-update discovery tip only when auto-update is off and not dismissed, and permanently hides on dismiss or enable', async () => {
    const clearStore = () => { try { localStorage.removeItem('construct.autoUpdateTipDismissed'); } catch { /* node */ } };
    clearStore();

    const a = world();
    a.on('GET', '/api/notices/dismissed', { json: [] });
    a.on('POST', '/api/notices/dismissed', b => ({ json: [(b as { key: string }).key] }));
    await a.be.start();
    // Auto-update is off and tip has not been dismissed yet.
    expect(a.be.snapshot().prefs.autoUpdate).toBe(false);
    expect(a.be.snapshot().autoUpdateTip).toBe(true);

    // Dismissing hides the tip permanently without enabling auto-update.
    a.be.dismissAutoUpdateTip();
    await a.settle();
    expect(a.be.snapshot().autoUpdateTip).toBe(false);
    expect(a.be.snapshot().prefs.autoUpdate).toBe(false);
    expect(a.calls.some(c => c.method === 'POST' && c.path === '/api/notices/dismissed' && (c.body as { key?: string })?.key === 'tip:auto-update')).toBe(true);

    // When the agent already has tip:auto-update dismissed, it does not show again.
    clearStore();
    const b = world();
    b.on('GET', '/api/notices/dismissed', { json: ['tip:auto-update'] });
    await b.be.start();
    expect(b.be.snapshot().autoUpdateTip).toBe(false);

    // Enabling from the tip enables auto-update and permanently dismisses the tip even if later toggled off.
    clearStore();
    const c = world();
    let devAuto = false;
    let meAuto = false;
    let hostAuto = false;
    c.on('GET', '/api/notices/dismissed', { json: [] });
    c.on('POST', '/api/notices/dismissed', body => ({ json: [(body as { key: string }).key] }));
    c.on('GET', '/api/device/settings', () => ({ json: { channel: 'stable', autoUpdate: devAuto, startWithOs: false } }));
    c.on('PUT', '/api/device/settings', body => {
      const b2 = body as { autoUpdate?: boolean };
      if (b2.autoUpdate !== undefined) devAuto = b2.autoUpdate;
      return { json: { channel: 'stable', autoUpdate: devAuto, startWithOs: false } };
    });
    c.on('GET', `/api/engines/${E1}/api/v1/me/updates`, () => ({ json: { autoReprovision: meAuto } }));
    c.on('PUT', `/api/engines/${E1}/api/v1/me/updates`, body => {
      const b2 = body as { autoReprovision?: boolean };
      if (b2.autoReprovision !== undefined) meAuto = b2.autoReprovision;
      return { json: { autoReprovision: meAuto } };
    });
    c.on('GET', `/api/engines/${E1}/api/v1/host/updates/status`, () => ({
      json: { supportsAutoApply: true, installed: { commit: 'c'.repeat(40), packageVersion: '3.1.0', installedAt: null, source: 'x' }, current: null, history: [], recoveryRecord: null, latestKnown: null, version: '3.1.0', channel: 'main', auto: hostAuto, available: { version: '3.2.0', commit: 'e'.repeat(40) }, availableError: null, databaseCopy: null },
    }));
    c.on('GET', `/api/engines/${E1}/api/v1/host/config`, () => ({
      json: { updates: { repository: 'o/r', channel: 'main', auto: hostAuto, drainTimeoutMinutes: 60, healthTimeoutSeconds: 120, source: 'stored', updatedAt: null } },
    }));
    c.on('PUT', `/api/engines/${E1}/api/v1/host/config`, body => {
      const u = (body as { updates?: { auto?: boolean } }).updates;
      if (u?.auto !== undefined) hostAuto = u.auto;
      return { json: {} };
    });
    await c.be.start();
    expect(c.be.snapshot().autoUpdateTip).toBe(true);
    c.be.enableAutoUpdateFromTip();
    await c.settle();
    expect(c.be.snapshot().autoUpdateTip).toBe(false);
    expect(c.be.snapshot().prefs.autoUpdate).toBe(true);
    expect(c.calls.some(x => x.method === 'PUT' && x.path === '/api/device/settings' && (x.body as { autoUpdate?: boolean })?.autoUpdate === true)).toBe(true);
    expect(c.calls.some(x => x.method === 'POST' && x.path === '/api/notices/dismissed' && (x.body as { key?: string })?.key === 'tip:auto-update')).toBe(true);
    c.be.setPrefs({ autoUpdate: false });
    await c.settle();
    expect(c.be.snapshot().autoUpdateTip).toBe(false);

    // When auto-update is already enabled at startup, the tip does not show.
    clearStore();
    const d = world();
    d.on('GET', '/api/notices/dismissed', { json: [] });
    d.on('GET', '/api/device/settings', { json: { channel: 'stable', autoUpdate: true, startWithOs: true } });
    await d.be.start();
    expect(d.be.snapshot().autoUpdateTip).toBe(false);
    clearStore();
  });
});

describe('SseParser', () => {
  it('splits events across chunks', () => {
    const got: [string, string, string | null][] = [];
    const p = new SseParser((t, d, id) => got.push([t, d, id]));
    p.feed(': connected\n\nid: 5\nevent: job.progress\ndata: {"a"');
    p.feed(':1}\n\nevent: reset\r\ndata: {"seq":9}\r\n\r\n');
    expect(got).toEqual([['job.progress', '{"a":1}', '5'], ['reset', '{"seq":9}', null]]);
  });
});

describe('ApiBackend key vault', () => {
  const secret = (name: string, extra: Record<string, unknown> = {}) => ({
    name, description: `note of ${name}`, hasUsername: false, autoApprove: false, readable: true, updatedAt: Date.parse('2026-11-13T10:00:00Z'), updatedBy: 'laptop',
    provenance: { kind: 'device', vm: null, engine: null, device: 'd1', requestId: null }, leases: [], ...extra,
  });
  const approval = (engine: string, id: string, vm: string, extra: Record<string, unknown> = {}) => ({
    engine, engineName: engine === E1 ? 'orchard' : 'lab', id, vm, op: 'request', title: 'Key vault — access request', message: 'The VM asks', action: 'Approve',
    names: ['db'], reason: 'run the migration', source: `root@${vm}`, createdAt: 1, deadline: 2, ...extra,
  });

  function vaultWorld(engines?: { id: string; name: string; url: string }[], requestPollMs?: number) {
    const w = world({ ...(engines ? { engines } : {}), requestPollMs });
    w.on('GET', '/api/vault/secrets', { json: [secret('db', { hasUsername: true, leases: [{ engine: E1, engineName: 'orchard', vm: 'atlas', name: 'db', usesLeft: null, expiresAt: Date.now() + 3 * 3600e3 }] }), secret('npm', { autoApprove: true })] });
    w.on('GET', '/api/vault/history', { json: [{ name: 'db', action: 'added', revision: 1, at: '2026-11-13T10:00:00Z', actor: 'device:d1', provenance: { kind: 'device', vm: null, engine: null, device: 'd1', requestId: null } }] });
    w.on('GET', '/api/vault/approvals', { json: { approvals: [], unreachable: [] } });
    w.on('GET', '/api/vault/entry-requests', { json: { requests: [], unreachable: [] } });
    w.on('GET', '/api/vault/files', { json: { files: [], unreachable: [] } });
    for (const e of engines ?? [{ id: E1 }]) w.on('GET', `/api/vault/engines/${e.id}/mode`, { json: { engine: e.id, mode: 'locked', holdsKey: false, records: true, unlockedVms: [] } });
    return w;
  }

  it('lists secrets, leases, history and each host\'s mode, never a value', async () => {
    const { be } = vaultWorld();
    await be.start();
    const s = be.snapshot();
    expect(s.secrets.map(x => [x.name, x.note, x.hasUsername, x.usedBy, x.auto])).toEqual([['db', 'note of db', true, ['atlas'], false], ['npm', 'note of npm', false, [], true]]);
    expect(s.leases).toEqual([expect.objectContaining({ secret: 'db', vmName: 'atlas · orchard', left: '3 h' })]);
    expect(s.history).toEqual([{ at: '2026-11-13 10:00', vmName: 'laptop', secret: 'db', event: 'Added' }]);
    expect(s.vaultModes).toEqual([{ hostId: E1, hostName: 'orchard', mode: 'locked' }]);
  });

  it('adds, updates, reveals, deletes and switches auto-approve through the agent; values and usernames stay out of the state', async () => {
    const { be, calls, on, settle } = vaultWorld();
    on('POST', '/api/vault/secrets', { json: secret('api', { hasUsername: true }) });
    on('PATCH', '/api/vault/secrets/db', { json: secret('db') });
    on('POST', '/api/vault/secrets/db/reveal', { json: { name: 'db', username: 'db-user', value: 'hunter2-value' } });
    on('DELETE', '/api/vault/secrets/npm', { status: 204 });
    on('PUT', '/api/vault/secrets/db/auto-approve', { status: 204 });
    await be.start();
    be.addSecret(' api ', 'the api', 'typed-value-1', ' api-user ');
    be.addSecret('plain', 'no user', 'typed-value-plain', '   ');
    be.updateSecret('db', { value: 'typed-value-2' });
    be.updateSecret('db', { username: ' new-user ' });
    be.updateSecret('db', { username: '' });
    expect(await be.revealSecret('db')).toEqual({ username: 'db-user', value: 'hunter2-value' });
    be.deleteSecret('npm');
    be.setAutoApprove('db', true);
    await settle();
    const sent = posts(calls).map(c => [c.method, c.path, c.body]);
    expect(sent.length).toBe(8);
    expect(sent).toEqual(expect.arrayContaining([
      ['POST', '/api/vault/secrets', { name: 'api', description: 'the api', value: 'typed-value-1', username: 'api-user', autoApprove: false }],
      ['POST', '/api/vault/secrets', { name: 'plain', description: 'no user', value: 'typed-value-plain', autoApprove: false }],
      ['PATCH', '/api/vault/secrets/db', { value: 'typed-value-2' }],
      ['PATCH', '/api/vault/secrets/db', { username: 'new-user' }],
      ['PATCH', '/api/vault/secrets/db', { username: '' }],
      ['POST', '/api/vault/secrets/db/reveal', undefined],
      ['DELETE', '/api/vault/secrets/npm', undefined],
      ['PUT', '/api/vault/secrets/db/auto-approve', { on: true }],
    ]));
    const all = JSON.stringify(be.snapshot());
    for (const v of ['hunter2-value', 'typed-value-1', 'typed-value-2', 'typed-value-plain', 'api-user', 'db-user', 'new-user']) expect(all).not.toContain(v);
  });

  it('shows each request with the VM and host its engine names, the agent\'s words apart, and answers it at that engine', async () => {
    const two = [{ id: E1, name: 'orchard', url: 'https://orchard.test:8443' }, { id: E2, name: 'lab', url: 'https://lab.test:8443' }];
    const { be, calls, on, settle } = vaultWorld(two);
    on('GET', '/api/vault/approvals', { json: { approvals: [approval(E2, 'a1', 'harbor'), approval(E1, 'a1', 'atlas', { action: 'Allow once' })], unreachable: [] } });
    on('GET', '/api/vault/entry-requests', { json: { requests: [{ engine: E1, engineName: 'orchard', id: 'e1', vm: 'atlas', name: 'stripe', description: 'Stripe test key', reason: 'for the checkout tests', source: 'root@atlas', createdAt: 3, expiresAt: 4 }], unreachable: [] } });
    on('POST', `/api/vault/approvals/${E2}/a1`, { status: 204 });
    await be.start();
    const r = be.snapshot().vaultRequests;
    expect(r.map(x => [x.id, x.kind, x.vmName, x.hostName, x.vmId, x.reason, x.action])).toEqual([
      [`${E2}/a1`, 'lease', 'harbor', 'lab', 'harbor', 'run the migration', 'Approve'],
      [`${E1}/a1`, 'lease', 'atlas', 'orchard', 'atlas', 'run the migration', 'Allow once'],
      [`${E1}/e1`, 'enter', 'atlas', 'orchard', 'atlas', 'Stripe test key — for the checkout tests', undefined],
    ]);
    // The same id on two engines: the answer goes to the engine of the card that was clicked.
    be.answerLease(`${E2}/a1`, true);
    expect(be.snapshot().vaultRequests.map(x => x.id)).toEqual([`${E1}/a1`, `${E1}/e1`]);
    await settle();
    expect(posts(calls).map(c => [c.path, c.body])).toEqual([[`/api/vault/approvals/${E2}/a1`, { decision: 'allow' }]]);
    // A read that still lists it does not bring the answered card back.
    expect(be.snapshot().vaultRequests.map(x => x.id)).toEqual([`${E1}/a1`, `${E1}/e1`]);
  });

  it('carries displayedElsewhere on approvals and entry requests reported by another app', async () => {
    const { be, on } = vaultWorld();
    on('GET', '/api/vault/approvals', { json: { approvals: [approval(E1, 'a1', 'atlas', { displayedElsewhere: true }), approval(E1, 'a2', 'atlas', { displayedElsewhere: false })], unreachable: [] } });
    on('GET', '/api/vault/entry-requests', { json: { requests: [{ engine: E1, engineName: 'orchard', id: 'e1', vm: 'atlas', name: 'stripe', description: 'Stripe test key', reason: 'test', source: 'root@atlas', createdAt: 3, expiresAt: 4, displayedElsewhere: true }], unreachable: [] } });
    await be.start();
    expect(be.snapshot().vaultRequests.map(x => [x.id, !!x.displayedElsewhere])).toEqual([
      [`${E1}/a1`, true],
      [`${E1}/a2`, false],
      [`${E1}/e1`, true],
    ]);
  });

  it('takes a request away when it was answered elsewhere, also when the read of its engine fails', async () => {
    // Finding 47: a request allowed in the pop-out stayed in the window.
    const two = [{ id: E1, name: 'orchard', url: 'https://orchard.test:8443' }, { id: E2, name: 'lab', url: 'https://lab.test:8443' }];
    const { be, on, settle } = vaultWorld(two);
    on('GET', '/api/vault/approvals', { json: { approvals: [approval(E1, 'a1', 'atlas'), approval(E2, 'a2', 'harbor')], unreachable: [] } });
    await be.start();
    on('GET', '/api/vault/approvals', { json: { approvals: [approval(E1, 'a1', 'atlas')], unreachable: [E2] } });
    be.onEvent('vault.approval.ended', { seq: 3, type: 'vault.approval.ended', engine: E2, data: { id: 'a2' } });
    expect(be.snapshot().vaultRequests.map(x => x.id)).toEqual([`${E1}/a1`]);
    await settle();
    expect(be.snapshot().vaultRequests.map(x => x.id)).toEqual([`${E1}/a1`]);
  });

  it('reads the requests again while one is on screen, so one answered where no event comes from leaves', async () => {
    // A host of the old release sends no event when its request is answered on the phone: the lone card stayed open.
    const { be, on, calls, settle } = vaultWorld(undefined, 30);
    on('GET', '/api/vault/approvals', { json: { approvals: [approval(E1, 'a1', 'atlas')], unreachable: [] } });
    await be.start();
    expect(be.snapshot().vaultRequests.map(x => x.id)).toEqual([`${E1}/a1`]);
    on('GET', '/api/vault/approvals', { json: { approvals: [], unreachable: [] } });
    await new Promise(r => setTimeout(r, 60));
    await settle();
    expect(be.snapshot().vaultRequests).toEqual([]);
    // Nothing on screen: no more reads.
    const reads = calls.filter(c => c.path === '/api/vault/approvals').length;
    await new Promise(r => setTimeout(r, 100));
    expect(calls.filter(c => c.path === '/api/vault/approvals').length).toBe(reads);
    be.dispose();
  });

  it('brings a card back when its answer failed', async () => {
    const { be, on, settle } = vaultWorld();
    on('GET', '/api/vault/approvals', { json: { approvals: [approval(E1, 'a1', 'atlas')], unreachable: [] } });
    on('POST', `/api/vault/approvals/${E1}/a1`, { status: 502, json: { title: 'engine-unreachable', status: 502, code: 'engine-unreachable' } });
    await be.start();
    be.answerLease(`${E1}/a1`, false);
    expect(be.snapshot().vaultRequests).toEqual([]);
    await settle();
    expect(be.snapshot().vaultRequests.map(x => x.id)).toEqual([`${E1}/a1`]);
    expect(be.snapshot().notice?.text).toBe('engine-unreachable');
  });

  const file = (engine: string, id: string, vm: string, path: string, extra: Record<string, unknown> = {}) => ({
    engine, engineName: engine === E1 ? 'orchard' : 'lab', id, vm, path, names: ['db'], type: 'text', size: 42, createdAt: 1, ...extra,
  });

  it('lists the files that still hold a secret with the VM and host that hold them, and answers each at its engine', async () => {
    const two = [{ id: E1, name: 'orchard', url: 'https://orchard.test:8443' }, { id: E2, name: 'lab', url: 'https://lab.test:8443' }];
    const { be, calls, on, settle } = vaultWorld(two);
    on('GET', '/api/vault/files', { json: { files: [file(E1, 'f1', 'atlas', '/root/.env', { names: ['db', 'npm'] }), file(E2, 'f1', 'harbor', '/srv/app.db', { type: 'sqlite' }), file(E1, 'f2', 'atlas', '/root/x', { type: 'odd' })], unreachable: [] } });
    on('POST', `/api/vault/files/${E2}/f1`, { status: 204 });
    on('POST', `/api/vault/files/${E1}/f1`, { status: 404, json: { title: 'No such file.', status: 404, code: 'not-found' } });
    await be.start();
    expect(be.snapshot().vaultFiles.map(f => [f.id, f.hostId, f.vmId, f.vmName, f.hostName, f.path, f.secrets, f.type, f.size])).toEqual([
      [`${E1}/f1`, E1, 'atlas', 'atlas', 'orchard', '/root/.env', ['db', 'npm'], 'text', 42],
      [`${E2}/f1`, E2, 'harbor', 'harbor', 'lab', '/srv/app.db', ['db'], 'sqlite', 42],
      [`${E1}/f2`, E1, 'atlas', 'atlas', 'orchard', '/root/x', ['db'], 'text', 42],
    ]);
    // The same id on two engines: the answer goes to the engine of the file that was clicked, and it leaves at once.
    be.answerFile(`${E2}/f1`, 'redact');
    expect(be.snapshot().vaultFiles.map(f => f.id)).toEqual([`${E1}/f1`, `${E1}/f2`]);
    await settle();
    expect(be.snapshot().notice?.text).toBe('Redacting app.db');
    // Decided elsewhere meanwhile: it stays away, nothing to retry.
    be.answerFile(`${E1}/f1`, 'keep');
    await settle();
    expect(be.snapshot().notice?.text).toBe('.env: decided already');
    expect(posts(calls).map(c => [c.path, c.body])).toEqual([[`/api/vault/files/${E2}/f1`, { action: 'redact' }], [`/api/vault/files/${E1}/f1`, { action: 'keep' }]]);
    // A read that still lists them does not bring the answered files back.
    be.onEvent('agent', { seq: 1, type: 'agent', engine: null, data: null });
    await settle();
    expect(be.snapshot().vaultFiles.map(f => f.id)).toEqual([`${E1}/f2`]);
  });

  it('brings a file back when its answer failed, and drops one decided on another device', async () => {
    const two = [{ id: E1, name: 'orchard', url: 'https://orchard.test:8443' }, { id: E2, name: 'lab', url: 'https://lab.test:8443' }];
    const { be, on, settle } = vaultWorld(two);
    on('GET', '/api/vault/files', { json: { files: [file(E1, 'f1', 'atlas', '/root/.env'), file(E2, 'f2', 'harbor', '/root/.npmrc')], unreachable: [] } });
    on('POST', `/api/vault/files/${E1}/f1`, { status: 502, json: { title: 'engine-unreachable', status: 502, code: 'engine-unreachable' } });
    await be.start();
    be.answerFile(`${E1}/f1`, 'delete');
    expect(be.snapshot().vaultFiles.map(f => f.id)).toEqual([`${E2}/f2`]);
    await settle();
    expect(be.snapshot().vaultFiles.map(f => f.id)).toEqual([`${E1}/f1`, `${E2}/f2`]);
    expect(be.snapshot().notice?.text).toBe('engine-unreachable');

    // Decided elsewhere: the engine's event takes it away at once, also while the next read cannot reach that engine.
    on('GET', '/api/vault/files', { json: { files: [file(E1, 'f1', 'atlas', '/root/.env')], unreachable: [E2] } });
    be.onEvent('vault.file.ended', { seq: 3, type: 'vault.file.ended', engine: E2, data: { id: 'f2' } });
    expect(be.snapshot().vaultFiles.map(f => f.id)).toEqual([`${E1}/f1`]);
    await settle();
    expect(be.snapshot().vaultFiles.map(f => f.id)).toEqual([`${E1}/f1`]);
    expect(be.snapshot().problems.requests).toBe('Not reachable: lab');

    // A new one arrives as an event.
    on('GET', '/api/vault/files', { json: { files: [file(E1, 'f1', 'atlas', '/root/.env'), file(E1, 'f3', 'atlas', '/root/.pgpass')], unreachable: [] } });
    be.onEvent('vault.file.added', { seq: 4, type: 'vault.file.added', engine: E1, data: { id: 'f3', vm: 'atlas' } });
    await settle();
    expect(be.snapshot().vaultFiles.map(f => f.id)).toEqual([`${E1}/f1`, `${E1}/f3`]);
  });

  it('saves an entered value at the engine that asked, overwrites nothing, and declines', async () => {
    const { be, calls, on, settle } = vaultWorld();
    const req = (id: string) => ({ engine: E1, engineName: 'orchard', id, vm: 'atlas', name: 'stripe', description: 'd', reason: '', source: '', createdAt: 1, expiresAt: 2 });
    on('GET', '/api/vault/entry-requests', { json: { requests: [req('e1'), req('e2'), req('e3')], unreachable: [] } });
    on('POST', `/api/vault/entry-requests/${E1}/e1`, { status: 204 });
    on('POST', `/api/vault/entry-requests/${E1}/e2`, { status: 409, json: { title: 'exists', status: 409, code: 'exists' } });
    on('POST', `/api/vault/entry-requests/${E1}/e3/decline`, { status: 204 });
    await be.start();
    be.enterSecret(`${E1}/e1`, 'pasted-value-1', ' stripe-user ');
    await settle();
    expect(be.snapshot().notice?.text).toBe('Saved stripe');
    be.enterSecret(`${E1}/e2`, 'pasted-value-2');
    await settle();
    expect(be.snapshot().notice?.text).toBe('stripe exists already; nothing was overwritten');
    be.enterSecret(`${E1}/e3`, null);
    await settle();
    expect(posts(calls).map(c => [c.path, c.body])).toEqual([
      [`/api/vault/entry-requests/${E1}/e1`, { value: 'pasted-value-1', username: 'stripe-user' }],
      [`/api/vault/entry-requests/${E1}/e2`, { value: 'pasted-value-2' }],
      [`/api/vault/entry-requests/${E1}/e3/decline`, undefined],
    ]);
    expect(JSON.stringify(be.snapshot())).not.toContain('pasted-value');
    expect(JSON.stringify(be.snapshot())).not.toContain('stripe-user');
  });

  it('keeps the requests of an engine that did not answer and says which', async () => {
    const two = [{ id: E1, name: 'orchard', url: 'https://orchard.test:8443' }, { id: E2, name: 'lab', url: 'https://lab.test:8443' }];
    const { be, on } = vaultWorld(two);
    on('GET', '/api/vault/approvals', { json: { approvals: [approval(E1, 'a1', 'atlas'), approval(E2, 'a2', 'harbor')], unreachable: [] } });
    await be.start();
    on('GET', '/api/vault/approvals', { json: { approvals: [], unreachable: [E2] } });
    be.onEvent('agent', { seq: 1, type: 'agent', engine: null, data: null });
    await new Promise(r => setTimeout(r, 30));
    expect(be.snapshot().vaultRequests.map(x => x.id)).toEqual([`${E2}/a2`]);
    expect(be.snapshot().problems.requests).toBe('Not reachable: lab');
  });

  it('sets a host\'s vault mode and lists what a revoked device could read', async () => {
    const { be, calls, on, settle } = vaultWorld();
    on('PUT', `/api/vault/engines/${E1}/mode`, { json: { engine: E1, mode: 'available', holdsKey: true, records: true, unlockedVms: [] } });
    on('GET', '/api/devices', { json: [{ id: 'd1', name: 'laptop', me: true, revoked: false, added: '2026-11-01T00:00:00Z', acknowledgedBy: [] }, { id: 'd2', name: 'phone', me: false, revoked: true, added: '2026-11-02T00:00:00Z', acknowledgedBy: ['x'] }] });
    on('GET', '/api/devices/d2/secrets', { json: [{ name: 'db', description: '' }, { name: 'npm', description: '' }] });
    await be.start();
    be.setVaultMode(E1, 'available');
    be.openRevocation('d2');
    await settle();
    expect(posts(calls).map(c => [c.path, c.body])).toEqual([[`/api/vault/engines/${E1}/mode`, { mode: 'available' }]]);
    const r = be.snapshot().revocation!;
    expect(r.hosts).toEqual([{ name: 'orchard', confirmed: true }]);
    expect(r.rotate.map(x => [x.secret, x.done])).toEqual([['db', false], ['npm', false]]);
    be.markRotated('db');
    expect(be.snapshot().revocation!.rotate[0].done).toBe(true);
  });
});

describe('ApiBackend profiles', () => {
  const doc = (name: string) => ({ name, repos: [{ url: 'https://example.test/r.git' }], sdks: {}, mcp: [], hostPackages: [], provisionCommands: [], tests: {} });
  function profileWorld() {
    const w = world();
    const p = `/api/engines/${E1}/api/v1`;
    w.on('GET', `${p}/profiles`, { json: [{ name: 'web', revision: 4 }, { name: 'tools', revision: 2 }] });
    w.on('GET', `${p}/profiles/web`, { json: { name: 'web', revision: 4, profile: doc('web') } });
    w.on('GET', `${p}/profiles/tools`, { json: { name: 'tools', revision: 2, profile: { ...doc('tools'), extra: 1 } } });
    w.on('GET', `${p}/profile-conflicts`, { json: [{ id: 'c1', profile: 'tools', profileRevision: 2, fields: ['repos'], base: null, ours: null, theirs: null, merged: null }] });
    return { ...w, p };
  }

  it('reads profiles from the store\'s engine, keeps the document and marks an open conflict', async () => {
    const { be } = profileWorld();
    await be.start();
    const s = be.snapshot();
    expect(s.projects.map(x => [x.name, x.revision, x.conflict, x.repos.length])).toEqual([['tools', 2, true, 1], ['web', 4, false, 1]]);
    expect(s.projects[0].doc).toMatchObject({ extra: 1 });
    expect(s.sync.remote).toBe('orchard');
  });

  it('saves with the revision the editor read; the engine\'s answer decides what the page says', async () => {
    const { be, calls, on, p } = profileWorld();
    await be.start();
    on('PUT', `${p}/profiles/web`, { json: { status: 'written', revision: 5, file: '', conflictId: null, fields: null } });
    expect(await be.saveProfile('web', doc('web'), 3)).toEqual({ ok: true, text: 'Saved' });
    expect(posts(calls).at(-1)).toMatchObject({ method: 'PUT', path: `${p}/profiles/web`, body: { profile: doc('web'), baseRevision: 3 } });
    on('PUT', `${p}/profiles/web`, { json: { status: 'conflict', revision: null, file: null, conflictId: 'c2', fields: ['repos'] } });
    expect(await be.saveProfile('web', doc('web'), 4)).toEqual({ ok: false, changed: true, text: 'web changed meanwhile; an agent is resolving this' });
    on('PUT', `${p}/profiles/web`, { status: 409, json: { title: 'refused-by-store', status: 409, code: 'refused-by-store' } });
    on('GET', `${p}/profiles`, { json: [{ name: 'web', revision: 6 }] });
    on('GET', `${p}/profiles/web`, { json: { name: 'web', revision: 6, profile: doc('web') } });
    expect(await be.saveProfile('web', doc('web'), 4)).toEqual({ ok: false, changed: true, text: 'web changed meanwhile; this is the current version' });
    expect(be.snapshot().projects.find(x => x.name === 'web')!.revision).toBe(6);
    on('PUT', `${p}/profiles/web`, { status: 400, json: { title: 'invalid-profile', status: 400, code: 'invalid-profile', detail: 'repos[0].url is missing' } });
    expect(await be.saveProfile('web', doc('web'), 6)).toEqual({ ok: false, changed: false, text: 'repos[0].url is missing' });
  });

  it('keeps the open conflicts with both sides and what the agent started on each did', async () => {
    const { be, on, p, settle } = profileWorld();
    on('GET', `${p}/profile-conflicts`, { json: [{ id: 'conflict:c1', profile: 'tools', profileRevision: 2, fields: ['repos'],
      base: doc('tools'), ours: { ...doc('tools'), repos: [] }, theirs: doc('tools'), merged: doc('tools') }] });
    on('GET', '/api/profiles/conflicts/status', { json: [{ id: 'conflict:c1', profile: 'tools', engine: E1, vm: 'harbor', state: 'failed',
      message: 'The agent in harbor wrote no resolution (exit 1).', startedAt: '2026-11-21T14:00:00Z', finishedAt: '2026-11-21T14:01:00Z', automatic: true }] });
    await be.start();
    await settle();
    const c = be.snapshot().conflicts!;
    expect(c).toHaveLength(1);
    expect(c[0]).toMatchObject({ id: 'conflict:c1', profile: 'tools', fields: ['repos'], ours: { repos: [] }, theirs: { name: 'tools' }, merged: { name: 'tools' } });
    expect(c[0].dispatch).toEqual({ state: 'failed', vm: 'harbor', host: 'orchard', message: 'The agent in harbor wrote no resolution (exit 1).', automatic: true });
  });

  it('syncs through the agent, then reads profiles, conflicts and the upstream repos again', async () => {
    const { be, calls, on, settle } = profileWorld();
    await be.start();
    await settle();
    on('POST', '/api/profiles/sync', { json: { syncedVms: 1, updated: 2, conflicts: 1, errors: [] } });
    const reads = (path: string) => calls.filter(c => c.method === 'GET' && c.path.endsWith(path)).length;
    const [profiles, upstream, statuses] = [reads('/api/v1/profiles'), reads('/api/upstream'), reads('/api/profiles/conflicts/status')];
    be.syncProjects();
    await settle();
    expect(posts(calls).map(c => c.path)).toContain('/api/profiles/sync');
    expect(be.snapshot().notice?.text).toBe('Synced profiles; 1 conflict open');
    expect(reads('/api/v1/profiles')).toBeGreaterThan(profiles);
    expect(reads('/api/upstream')).toBeGreaterThan(upstream);
    expect(reads('/api/profiles/conflicts/status')).toBeGreaterThan(statuses);

    on('POST', '/api/profiles/sync', { json: { syncedVms: 1, updated: 0, conflicts: 0, errors: ['lab-vm: broken.json is not a valid profile; it is skipped until it is.', 'other'] } });
    be.syncProjects();
    await settle();
    expect(be.snapshot().notice?.text).toBe('Synced profiles; lab-vm: broken.json is not a valid profile; it is skipped until it is. (and 1 more)');

    on('POST', '/api/profiles/sync', { status: 409, json: { title: 'No store', status: 409, code: 'no-store' } });
    be.syncProjects();
    await settle();
    expect(be.snapshot().notice?.text).toMatch(/^Sync failed: /);
  });

  it('starts an agent in the chosen VM and follows it to the resolution', async () => {
    const { be, calls, on, p, settle } = profileWorld();
    await be.start();
    await settle();
    const atlas = be.snapshot().vms.find(v => v.name === 'atlas')!;
    const running = { id: 'c1', profile: 'tools', engine: E1, vm: 'atlas', state: 'running', message: null, startedAt: '2026-11-21T14:00:00Z', finishedAt: null, automatic: false };
    on('POST', '/api/profiles/conflicts/c1/dispatch', { status: 202, json: running });
    be.dispatchConflict('c1', atlas.id);
    await settle();
    expect(posts(calls).at(-1)).toMatchObject({ path: '/api/profiles/conflicts/c1/dispatch', body: { engineId: E1, vmName: 'atlas' } });
    expect(be.snapshot().conflicts![0].dispatch).toMatchObject({ state: 'running', vm: 'atlas', host: 'orchard' });

    // The agent resolved it: the profiles event brings the status and the closed conflict.
    on('GET', '/api/profiles/conflicts/status', { json: [{ ...running, state: 'resolved', message: 'Resolved by the agent in atlas.', finishedAt: '2026-11-21T14:02:00Z' }] });
    on('GET', `${p}/profile-conflicts`, { json: [] });
    be.onEvent('profiles', { seq: 9, type: 'profiles', engine: null, data: { conflict: 'c1', state: 'resolved' } });
    await settle();
    expect(be.snapshot().conflicts).toEqual([]);
    expect(be.snapshot().projects.find(x => x.name === 'tools')!.conflict).toBe(false);

    // Without a VM the device picks one; a refusal is the notice.
    on('POST', '/api/profiles/conflicts/c1/dispatch', { status: 409, json: { title: 'No running primary VM is reachable', status: 409, code: 'no-running-vm' } });
    be.dispatchConflict('c1');
    await settle();
    expect(posts(calls).at(-1)).toMatchObject({ path: '/api/profiles/conflicts/c1/dispatch', body: {} });
    expect(be.snapshot().notice?.text).toBeTruthy();
  });

  it('resolves a conflict by hand at the store\'s engine and reads the profiles again', async () => {
    const { be, calls, on, p, settle } = profileWorld();
    await be.start();
    await settle();
    on('POST', `${p}/profile-conflicts/c1/resolve`, { json: { status: 'written', revision: 3, file: '{}', conflictId: null, fields: null } });
    const reads = calls.filter(c => c.path.endsWith('/api/v1/profiles')).length;
    expect(await be.resolveConflict('c1', doc('tools'))).toEqual({ ok: true, text: 'Resolved' });
    expect(posts(calls).at(-1)).toMatchObject({ path: `${p}/profile-conflicts/c1/resolve`, body: { profile: doc('tools') } });
    expect(calls.filter(c => c.path.endsWith('/api/v1/profiles')).length).toBeGreaterThan(reads);

    on('POST', `${p}/profile-conflicts/c1/resolve`, { json: { status: 'recomputed', revision: null, file: null, conflictId: 'c9', fields: null } });
    expect(await be.resolveConflict('c1', doc('tools'))).toEqual({ ok: false, changed: true, text: 'tools changed meanwhile; it is in conflict again' });
    on('POST', `${p}/profile-conflicts/c1/resolve`, { json: { status: 'closed', revision: null, file: null, conflictId: null, fields: null } });
    expect(await be.resolveConflict('c1', doc('tools'))).toEqual({ ok: true, text: 'Already resolved elsewhere' });
    on('POST', `${p}/profile-conflicts/c1/resolve`, { status: 400, json: { title: 'invalid-profile', status: 400, code: 'invalid-profile', detail: 'repos[0].url is missing' } });
    expect(await be.resolveConflict('c1', doc('tools'))).toEqual({ ok: false, changed: false, text: 'repos[0].url is missing' });
  });

  it('resolves a conflict in favour of the deletion with delete: true', async () => {
    const { be, calls, on, p, settle } = profileWorld();
    await be.start();
    await settle();
    on('POST', `${p}/profile-conflicts/c1/resolve`, { json: { status: 'written', revision: 7, file: null, conflictId: null, fields: null } });
    on('GET', `${p}/profiles`, { json: [{ name: 'web', revision: 4 }] });
    on('GET', `${p}/profile-conflicts`, { json: [] });
    expect(await be.resolveConflict('c1', null)).toEqual({ ok: true, text: 'Resolved: tools is deleted' });
    expect(posts(calls).at(-1)).toMatchObject({ path: `${p}/profile-conflicts/c1/resolve`, body: { profile: null, delete: true } });
    expect(be.snapshot().projects.map(x => x.name)).toEqual(['web']);
    expect(be.snapshot().conflicts).toEqual([]);
  });

  it('keeps the last open conflicts when they cannot be read, and says so', async () => {
    const { be, on, p, settle } = profileWorld();
    await be.start();
    await settle();
    expect(be.snapshot().conflicts!.map(c => c.id)).toEqual(['c1']);
    on('GET', `${p}/profile-conflicts`, { status: 503, json: { title: 'store-unavailable', status: 503, code: 'store-unavailable' } });
    be.syncProjects();
    await settle();
    expect(be.snapshot().conflicts!.map(c => c.id)).toEqual(['c1']);
    expect(be.snapshot().projects.find(x => x.name === 'tools')!.conflict).toBe(true);
    expect(be.snapshot().problems.conflicts).toMatch(/^Open conflicts could not be read: /);

    // Read again: the problem goes, the list is the engine's.
    on('GET', `${p}/profile-conflicts`, { json: [] });
    be.syncProjects();
    await settle();
    expect(be.snapshot().conflicts).toEqual([]);
    expect(be.snapshot().problems.conflicts).toBeUndefined();
  });

  it('marks a sync pass as running and starts no second one meanwhile', async () => {
    const { be, calls, on, settle } = profileWorld();
    await be.start();
    await settle();
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    on('POST', '/api/profiles/sync', async () => { await gate; return { json: { syncedVms: 0, updated: 0, conflicts: 0, errors: [] } }; });
    be.syncProjects();
    await settle();
    expect(be.snapshot().syncing).toBe(true);
    be.syncProjects();
    await settle();
    expect(posts(calls).filter(c => c.path === '/api/profiles/sync')).toHaveLength(1);
    release();
    await settle();
    expect(be.snapshot().syncing).toBe(false);
    expect(be.snapshot().notice?.text).toBe('Synced profiles');

    // A failed pass ends the running state too.
    on('POST', '/api/profiles/sync', { status: 409, json: { title: 'No store', status: 409, code: 'no-store' } });
    be.syncProjects();
    await settle();
    expect(be.snapshot().syncing).toBe(false);
  });

  it('keeps a failing profile route to the projects page', async () => {
    const { be, on, p } = profileWorld();
    on('GET', `${p}/profiles`, { status: 403, json: { title: 'devices-only', status: 403, code: 'devices-only' } });
    await be.start();
    expect(be.snapshot().problems.projects).toBe('devices-only');
    expect(be.snapshot().vms.length).toBe(1);
  });
});

describe('ApiBackend events and jobs', () => {
  it('re-reads only the VM\'s backups after a backup event, and the engine after a VM change', async () => {
    const { be, calls, settle } = world();
    await be.start();
    const before = calls.length;
    be.onEvent('backup.added', { seq: 1, type: 'backup.added', engine: E1, data: { id: 'b1', vm: 'atlas' } });
    await settle();
    expect(calls.slice(before).map(c => c.path)).toEqual([`/api/engines/${E1}/api/v1/vms/atlas/backups`]);
    const mid = calls.length;
    be.onEvent('vm.power', { seq: 2, type: 'vm.power', engine: E1, data: { id: 'atlas', vm: 'atlas' } });
    await settle();
    expect(calls.slice(mid).map(c => c.path)).toContain(`/api/engines/${E1}/api/v1/vms`);
  });

  it('never shows a job as running again after it ended', async () => {
    const { be, on, settle } = world();
    on('POST', `/api/engines/${E1}/vms/atlas/jobs`, { status: 202, json: { jobId: 'j1', kind: 'provision', replayed: false } });
    on('GET', `/api/engines/${E1}/api/v1/jobs/j1`, { json: job('j1', 'atlas', 'running') });
    await be.start();
    be.reprovision('atlas');
    await settle();
    on('GET', `/api/engines/${E1}/api/v1/jobs/j1`, { json: job('j1', 'atlas', 'failed') });
    be.onEvent('job.ended', { seq: 3, type: 'job.ended', engine: E1, data: { id: 'j1', vm: 'atlas' } });
    await settle();
    // A late progress read and a stale list still say running.
    on('GET', `/api/engines/${E1}/api/v1/jobs/j1`, { json: job('j1', 'atlas', 'running') });
    on('GET', `/api/engines/${E1}/api/v1/jobs`, { json: [job('j1', 'atlas', 'running')] });
    be.onEvent('job.progress', { seq: 2, type: 'job.progress', engine: E1, data: { id: 'j1', vm: 'atlas' } });
    be.onEvent('engine.reset', { seq: 4, type: 'engine.reset', engine: E1, data: null });
    await settle();
    expect(activeJob(be.snapshot(), 'atlas')).toMatchObject({ state: 'failed' });
  });

  it('starts a reinstall with the fresh-image switch through the agent, shows its failed step, and retries it through the agent', async () => {
    const { be, calls, on, settle } = world();
    on('POST', `/api/engines/${E1}/vms/atlas/jobs`, { status: 202, json: { jobId: 'r1', kind: 'reinstall', replayed: false } });
    on('GET', `/api/engines/${E1}/api/v1/jobs/r1`, { json: job('r1', 'atlas', 'running', 'reinstall', [{ at: '', text: 'backing up', step: 'backup', state: 'running', percent: null }]) });
    await be.start();
    be.reinstall('atlas', true);
    await settle();
    expect(be.snapshot().notice).toBeNull();
    expect(posts(calls)[0].body).toMatchObject({ kind: 'reinstall', freshImage: true });
    expect(activeJob(be.snapshot(), 'atlas')).toMatchObject({ kind: 'reinstall', state: 'running', step: 'Backing up', stepIndex: 1, stepCount: 11 });
    on('GET', `/api/engines/${E1}/api/v1/jobs/r1`, { json: { ...job('r1', 'atlas', 'failed', 'reinstall', [{ at: '', text: 'apt locked', step: 'provision', state: 'failed', percent: null }]), result: { failedStep: 'create' }, error: 'driver-failed' } });
    be.onEvent('job.ended', { seq: 5, type: 'job.ended', engine: E1, data: { id: 'r1', vm: 'atlas' } });
    await settle();
    const j = activeJob(be.snapshot(), 'atlas')!;
    expect(j).toMatchObject({ kind: 'reinstall', state: 'failed', step: 'Creating', error: 'driver-failed', log: ['apt locked'] });
    on('POST', `/api/engines/${E1}/jobs/r1/retry`, { status: 202, json: { jobId: 'r2', kind: 'reinstall', replayed: false } });
    on('GET', `/api/engines/${E1}/api/v1/jobs/r2`, { json: { ...job('r2', 'atlas', 'running', 'reinstall'), created: '2026-11-13T11:00:00Z' } });
    on('GET', `/api/engines/${E1}/api/v1/jobs`, { json: [{ ...job('r2', 'atlas', 'running', 'reinstall'), created: '2026-11-13T11:00:00Z' }] });
    be.retryJob(j.id);
    await settle();
    const p = posts(calls);
    expect(p.map(c => c.path)).toEqual([`/api/engines/${E1}/vms/atlas/jobs`, `/api/engines/${E1}/jobs/r1/retry`]);
    expect(activeJob(be.snapshot(), 'atlas')).toMatchObject({ kind: 'reinstall', state: 'running' });
  });

  it('restores a backup through the agent, which holds the key, and retries a failed restore the same way', async () => {
    const { be, calls, on, settle } = world();
    const b = 'c'.repeat(32);
    let n = 0;
    on('POST', `/api/engines/${E1}/vms/atlas/backups/${b}/restore`, () => ({ json: { jobId: `x${++n}`, replayed: false } }));
    on('GET', `/api/engines/${E1}/api/v1/jobs/x1`, { json: job('x1', 'atlas', 'running', 'restore') });
    on('GET', `/api/engines/${E1}/api/v1/jobs`, { json: [job('x1', 'atlas', 'running', 'restore')] });
    await be.start();
    be.restoreBackup('atlas', 'f'.repeat(32));
    be.restoreBackup('atlas', b);
    await settle();
    expect(activeJob(be.snapshot(), 'atlas')).toMatchObject({ kind: 'restore', state: 'running', step: 'Restoring' });
    on('GET', `/api/engines/${E1}/api/v1/jobs/x1`, { json: { ...job('x1', 'atlas', 'failed', 'restore'), result: { backupId: b } } });
    be.onEvent('job.ended', { seq: 6, type: 'job.ended', engine: E1, data: { id: 'x1', vm: 'atlas' } });
    await settle();
    on('GET', `/api/engines/${E1}/api/v1/jobs/x2`, { json: { ...job('x2', 'atlas', 'succeeded', 'restore'), created: '2026-11-13T11:00:00Z' } });
    be.retryJob(activeJob(be.snapshot(), 'atlas')!.id);
    await settle();
    const p = posts(calls);
    // Only the backup the VM has; no restore route of the engine is called without the key.
    expect(p.map(c => c.path)).toEqual([`/api/engines/${E1}/vms/atlas/backups/${b}/restore`, `/api/engines/${E1}/vms/atlas/backups/${b}/restore`]);
    expect((p[0].body as { requestId: string }).requestId).not.toBe((p[1].body as { requestId: string }).requestId);
    expect(be.snapshot().notice?.text).toBe('Restored atlas');
  });
});

describe('ApiBackend device, connections and vault', () => {
  const conn = { engine: E1, vm: 'atlas', alias: 'atlas', state: 'running', address: { host: 'atlas.test', port: 22, kind: 'forwarded' }, linked: true,
    forwards: [
      { id: 'f1', label: 'vite', target: 'client', status: 'up', vmPort: 5173, localPort: 5173, url: 'http://127.0.0.1:5173', message: '', closable: true, child: null },
      { id: 'f2', label: 'web', target: 'lan', status: 'up', vmPort: 8000, localPort: null, url: null, message: '', closable: false, child: null },
    ],
    mic: { enabled: true, capturing: false, error: null }, sshConfig: 'written' };

  it('opens T3 Code, VS Code and SSH through the agent for the VM\'s own engine', async () => {
    const { be, calls, on, settle } = world({ engines: [{ id: E1, name: 'orchard', url: 'https://orchard.test:8443' }, { id: E2, name: 'lab', url: 'https://lab.test:8443' }] });
    for (const [e, vm] of [[E1, 'atlas'], [E2, 'harbor']]) on('POST', `/api/connections/${e}/${vm}/open`, b => ({ json: { what: (b as { what: string }).what, alias: vm } }));
    await be.start();
    be.open('harbor', 't3');
    be.open('atlas', 'ssh');
    await settle();
    expect(posts(calls).map(c => [c.path, c.body])).toEqual([[`/api/connections/${E2}/harbor/open`, { what: 't3' }], [`/api/connections/${E1}/atlas/open`, { what: 'ssh' }]]);
  });

  it('shows this device\'s forwards, microphone and alias, and closes only a forward it opened', async () => {
    const { be, calls, on, settle } = world();
    on('GET', '/api/connections', { json: [conn] });
    on('DELETE', `/api/connections/${E1}/atlas/forwards/f1`, { status: 204 });
    on('PUT', `/api/connections/${E1}/atlas/mic`, { json: { enabled: false, capturing: false, error: null } });
    on('DELETE', `/api/connections/${E1}/atlas/ssh-config`, { status: 204 });
    await be.start();
    const atlas = be.snapshot().vms.find(v => v.name === 'atlas')!;
    expect(atlas.forwards.map(f => [f.id, f.port, f.to, f.closable])).toEqual([['f1', 5173, 'This device', true], ['f2', 8000, 'LAN', false]]);
    expect(atlas.sharing.mic).toBe(true);
    expect(atlas.link).toEqual({ alias: 'atlas', sshConfig: 'written', share: null });
    be.closeForward('atlas', 'f2');
    be.closeForward('atlas', 'f1');
    be.setSharing('atlas', 'mic', false);
    be.setSshAlias('atlas', false);
    await settle();
    expect(posts(calls).map(c => [c.method, c.path, c.body]).sort()).toEqual([
      ['DELETE', `/api/connections/${E1}/atlas/forwards/f1`, undefined], ['DELETE', `/api/connections/${E1}/atlas/ssh-config`, undefined], ['PUT', `/api/connections/${E1}/atlas/mic`, { on: false }],
    ]);
  });

  it('keeps a failing connections read to the Connections page', async () => {
    const { be, on } = world();
    on('GET', '/api/connections', { status: 500, json: { title: 'links down', status: 500 } });
    await be.start();
    const atlas = be.snapshot().vms.find(v => v.name === 'atlas')!;
    expect(atlas.problems).toEqual({ connection: 'links down' });
    expect(be.snapshot().hosts.every(h => !h.problem)).toBe(true);
  });

  it('reads this device\'s channel and updates, and saves them through the agent', async () => {
    const { be, calls, on, settle } = world();
    on('GET', '/api/update', { json: { version: '3.1.0', channel: 'nightly', available: '3.3.0', state: 'idle', error: null, installed: true, checkedAt: null } });
    on('GET', '/api/device/settings', { json: { channel: 'nightly', autoUpdate: true, startWithOs: true } });
    on('GET', `/api/engines/${E1}/api/v1/me/updates`, { json: { autoReprovision: true } });
    on('PUT', '/api/device/settings', b => ({ json: { channel: 'stable', autoUpdate: true, startWithOs: false, ...(b as object) } }));
    on('PUT', `/api/engines/${E1}/api/v1/me/updates`, { json: { autoReprovision: false } });
    // The host this user administers updates itself too; the one switch covers it (owner, 2026-11-24).
    on('GET', `/api/engines/${E1}/api/v1/host/updates/status`, { json: { supportsAutoApply: true, installed: { commit: 'c'.repeat(40), packageVersion: '3.1.0', installedAt: null, source: 'x' }, current: null, history: [], recoveryRecord: null, latestKnown: null, version: '3.1.0', channel: 'main', auto: true, available: null, availableError: null, databaseCopy: null } });
    on('GET', `/api/engines/${E1}/api/v1/host/config`, { json: { updates: { repository: 'o/r', channel: 'main', auto: true, drainTimeoutMinutes: 60, healthTimeoutSeconds: 120, source: 'stored', updatedAt: null } } });
    on('PUT', `/api/engines/${E1}/api/v1/host/config`, { json: {} });
    await be.start();
    const s = be.snapshot();
    expect(s.release).toBe('3.3.0');
    // An old host's "main" is the stable channel.
    expect(s.hosts.find(h => h.id === E1)?.channel).toBe('stable');
    expect(s.prefs).toMatchObject({ channel: 'nightly', autoUpdate: true, startWithOs: true });
    be.setPrefs({ channel: 'stable' });
    be.setPrefs({ startWithOs: false });
    be.setPrefs({ autoUpdate: false });
    // Flipped back before the host is read again: the host gets the latest position too.
    be.setPrefs({ autoUpdate: true });
    await settle();
    const hostWrites = posts(calls).filter(c => c.path.endsWith('/host/config')).map(c => (c.body as { updates: { auto: boolean } }).updates.auto);
    expect(hostWrites).toEqual([false, true]);
    expect(posts(calls).slice(0, 5).map(c => [c.path, c.body])).toEqual([
      ['/api/device/settings', { channel: 'stable' }], ['/api/device/settings', { startWithOs: false }],
      ['/api/device/settings', { autoUpdate: false }], [`/api/engines/${E1}/api/v1/me/updates`, { autoReprovision: false }],
      [`/api/engines/${E1}/api/v1/host/config`, { updates: { repository: 'o/r', channel: 'main', auto: false, drainTimeoutMinutes: 60, healthTimeoutSeconds: 120 } }],
    ]);
  });

  it('allows an approval for the span chosen, or the one the VM asked for, and takes a lease back at its engine', async () => {
    const { be, calls, on, settle } = world({ engines: [{ id: E1, name: 'orchard', url: 'https://orchard.test:8443' }, { id: E2, name: 'lab', url: 'https://lab.test:8443' }] });
    const item = (id: string, engine: string) => ({ engine, engineName: engine === E1 ? 'orchard' : 'lab', id, vm: 'atlas', op: 'request', title: '', message: '', action: 'Approve', names: ['tok'], reason: 'r', source: '', createdAt: 0, deadline: 0, uses: null, ttlSeconds: 7200 });
    on('GET', '/api/vault/approvals', { json: { approvals: [item('a1', E1), item('a2', E2)], unreachable: [] } });
    on('GET', '/api/vault/entry-requests', { json: { requests: [], unreachable: [] } });
    on('GET', '/api/vault/secrets', { json: [{ name: 'tok', description: '', hasUsername: false, autoApprove: false, readable: true, updatedAt: 0, updatedBy: '', provenance: null,
      leases: [{ engine: E2, engineName: 'lab', id: 'L9', vm: 'harbor', name: 'tok', usesLeft: null, expiresAt: Date.now() + 3600e3 }] }] });
    on('POST', `/api/vault/approvals/${E1}/a1`, { status: 204 });
    on('POST', `/api/vault/approvals/${E2}/a2`, { status: 204 });
    on('DELETE', `/api/vault/leases/${E2}/L9`, { status: 204 });
    await be.start();
    const reqs = be.snapshot().vaultRequests;
    expect(reqs.map(r => [r.id, r.span, r.ttlSeconds])).toEqual([[`${E1}/a1`, '2 h', 7200], [`${E2}/a2`, '2 h', 7200]]);
    be.answerLease(`${E1}/a1`, true, 900);
    be.answerLease(`${E2}/a2`, true);
    be.takeBack(be.snapshot().leases[0].id);
    await settle();
    expect(posts(calls).map(c => [c.method, c.path, c.body]).sort()).toEqual([
      ['DELETE', `/api/vault/leases/${E2}/L9`, undefined],
      ['POST', `/api/vault/approvals/${E1}/a1`, { decision: 'allow', ttlSeconds: 900 }],
      ['POST', `/api/vault/approvals/${E2}/a2`, { decision: 'allow' }],
    ]);
  });

  it('reads vault requests when the engine announces one, with no timer', async () => {
    const { be, calls, on, settle } = world();
    on('GET', '/api/vault/approvals', { json: { approvals: [], unreachable: [] } });
    on('GET', '/api/vault/entry-requests', { json: { requests: [], unreachable: [] } });
    await be.start();
    expect(be.snapshot().vaultRequests).toEqual([]);
    on('GET', '/api/vault/entry-requests', { json: { requests: [{ engine: E1, engineName: 'orchard', id: 'e1', vm: 'atlas', name: 'api-key', description: 'Key', reason: '', createdAt: 0, expiresAt: 0 }], unreachable: [] } });
    const before = calls.filter(c => c.path === '/api/vault/entry-requests').length;
    be.onEvent('vault.entry-request.added', { seq: 7, type: 'vault.entry-request.added', engine: E1, data: { id: 'e1' } });
    await settle();
    expect(calls.filter(c => c.path === '/api/vault/entry-requests').length).toBe(before + 1);
    expect(be.snapshot().vaultRequests.map(r => r.secret)).toEqual(['api-key']);
  });

  it('switches LAN access only on a solo host, and retries a failed provision on the host page', async () => {
    const { be, calls, on, settle } = world();
    on('GET', `/api/engines/${E1}/api/v1/host/lan-access`, { json: { enabled: false } });
    on('PUT', `/api/engines/${E1}/api/v1/host/lan-access`, { json: { enabled: true } });
    on('GET', `/api/engines/${E1}/api/v1/jobs`, { json: [job('h1', 'kai-box', 'failed'), job('h2', 'kai-box', 'failed', 'delete-vm')] });
    on('POST', `/api/engines/${E1}/jobs/h1/retry`, { status: 202, json: { jobId: 'h3', kind: 'provision', replayed: false } });
    await be.start();
    const host = be.snapshot().hosts[0];
    expect(host.lan).toBe(false);
    expect(host.jobs.map(j => [j.id, j.retry])).toEqual([['h2', false], ['h1', true]]);
    be.setLanAccess(E1, true);
    be.retryHostJob(E1, 'h2');
    be.retryHostJob(E1, 'h1');
    await settle();
    expect(posts(calls).map(c => [c.method, c.path, c.body])).toEqual([
      ['PUT', `/api/engines/${E1}/api/v1/host/lan-access`, { enabled: true }], ['POST', `/api/engines/${E1}/jobs/h1/retry`, {}],
    ]);
  });
});

describe('ApiBackend host fingerprint', () => {
  it('adds a remote host only with the fingerprint the user confirmed', async () => {
    const { be, calls, on, settle } = world();
    on('POST', '/api/engines/probe', { json: { url: 'https://lab.test:8443', pin: 'AA11', status: 'ok', known: null } });
    await be.start();
    expect(await be.probeHost(' lab.test:8443 ')).toEqual({ url: 'https://lab.test:8443', pin: 'AA11', known: false });
    be.createVm({ where: 'remote', name: 'quill', hostAddress: 'https://lab.test:8443', signIn: 'token', token: 'tok' });
    await settle();
    expect(be.snapshot().createError).toMatch(/fingerprint/);
    be.createVm({ where: 'remote', name: 'quill', hostAddress: 'https://lab.test:8443', signIn: 'token', token: 'tok', pin: 'BB22' });
    await settle();
    expect(be.snapshot().createError).toMatch(/different certificate/);
    expect(calls.some(c => c.method === 'POST' && c.path === '/api/engines')).toBe(false);
  });
});

describe('ApiBackend lost jobs', () => {
  it('does not bring back a job the agent reported lost when an older read arrives', async () => {
    const { be, on, settle } = world();
    on('POST', `/api/engines/${E1}/vms/atlas/jobs`, { status: 202, json: { jobId: 'j1', kind: 'provision', replayed: false } });
    on('GET', `/api/engines/${E1}/api/v1/jobs/j1`, { json: job('j1', 'atlas', 'running') });
    await be.start();
    be.reprovision('atlas');
    await settle();
    expect(activeJob(be.snapshot(), 'atlas')).toMatchObject({ state: 'running' });
    be.onEvent('job.lost', { seq: 6, type: 'job.lost', engine: E1, data: { id: 'j1' } });
    be.onEvent('job.progress', { seq: 5, type: 'job.progress', engine: E1, data: { id: 'j1', vm: 'atlas' } });
    await settle();
    expect(activeJob(be.snapshot(), 'atlas')).toBeNull();
  });
});

describe('ApiBackend repair agent', () => {
  const P = `/api/engines/${E1}/api/v1`;
  const failed = (id = 'f1', kind = 'provision') => ({ ...job(id, 'atlas', 'failed', kind), result: { fixPrompt: ['x'] } });
  const session = (o: Record<string, unknown> = {}) => ({
    id: 's1', vm: 'atlas', jobId: 'f1', jobKind: 'provision', state: 'working', outcome: null, automatic: false, started: '2026-11-13T10:01:00Z', ended: null,
    agent: 'claude', via: 'direct', retryJobId: null, retryRefused: null, lines: [], startedHere: false, ...o,
  });
  const line = (seq: number, kind: string, text: string | null, outcome: string | null = null) => ({ seq, at: '2026-11-13T10:01:00Z', kind, text, outcome });

  it('offers the start on a failed job, starts it, follows its output, sends one reply while it waits, and stops it', async () => {
    const { be, calls, on, settle } = world();
    on('GET', `${P}/jobs`, { json: [failed()] });
    await be.start();
    await settle();
    let j = activeJob(be.snapshot(), 'atlas')!;
    // The VM was asked once for a session that ran before the page opened: none (404).
    expect(calls.filter(c => c.path === `${P}/vms/atlas/repair`).length).toBe(1);
    expect(j).toMatchObject({ state: 'failed', repair: null, canRepair: true });
    on('POST', `${P}/vms/atlas/repair`, { status: 202, json: session({ lines: [line(1, 'start', null), line(2, 'tool', 'Bash: tail log')] }) });
    be.startRepair(j.id);
    await settle();
    j = activeJob(be.snapshot(), 'atlas')!;
    expect(j.canRepair).toBe(false);
    expect(j.repair).toMatchObject({ agent: 'Claude Code', state: 'working', messages: [{ from: 'tool', text: 'Bash: tail log' }], outcome: null });
    // A reply while it works is not sent.
    be.replyRepair(j.id, 'too early');
    await settle();
    expect(posts(calls).some(c => c.path.endsWith('/reply'))).toBe(false);
    // Output arrives as an event: only the lines after the last one read.
    on('GET', `${P}/vms/atlas/repair`, { json: session({ state: 'waiting', lines: [line(3, 'text', 'Retry, or switch the mirror?'), line(4, 'turn', null, 'question')] }) });
    be.onEvent('repair.output', { seq: 9, type: 'repair.output', engine: E1, data: { id: 's1', vm: 'atlas' } });
    await settle();
    expect(calls.filter(c => c.path === `${P}/vms/atlas/repair`).at(-1)!.query).toBe('?after=2');
    j = activeJob(be.snapshot(), 'atlas')!;
    expect(j.repair!.state).toBe('asking');
    expect(j.repair!.messages.map(m => m.from)).toEqual(['tool', 'agent']);
    on('POST', `${P}/vms/atlas/repair/s1/reply`, { status: 204 });
    on('GET', `${P}/vms/atlas/repair`, { json: session({ lines: [line(5, 'reply', 'retry it')] }) });
    be.replyRepair(j.id, 'retry it');
    be.replyRepair(j.id, 'twice');
    await settle();
    expect(posts(calls).filter(c => c.path.endsWith('/reply')).map(c => [c.path, c.body])).toEqual([[`${P}/vms/atlas/repair/s1/reply`, { text: 'retry it' }]]);
    j = activeJob(be.snapshot(), 'atlas')!;
    expect(j.repair).toMatchObject({ state: 'working' });
    expect(j.repair!.messages.at(-1)).toEqual({ from: 'user', text: 'retry it' });
    on('DELETE', `${P}/vms/atlas/repair/s1`, { status: 204 });
    on('GET', `${P}/vms/atlas/repair`, { json: session({ state: 'ended', outcome: 'stopped', lines: [] }) });
    be.stopRepair(j.id);
    await settle();
    expect(calls.filter(c => c.method === 'DELETE').map(c => c.path)).toEqual([`${P}/vms/atlas/repair/s1`]);
    expect(activeJob(be.snapshot(), 'atlas')).toMatchObject({ canRepair: true, repair: { state: 'stopped', outcome: 'Stopped' } });
  });

  it('follows an automatic repair on a provision or reinstall with warnings, and offers manual start when none runs', async () => {
    const warned = (id: string, kind = 'provision') => ({ ...job(id, 'atlas', 'succeeded', kind), warnings: ['Generating runtime config'] });
    const auto = world();
    auto.on('GET', `${P}/jobs`, { json: [warned('w0')] });
    auto.on('GET', `${P}/vms/atlas/repair`, { json: session({ jobId: 'w0', automatic: true, lines: [line(1, 'start', null), line(2, 'tool', 'Bash: tail log')] }) });
    await auto.be.start();
    await auto.settle();
    expect(warnedJob(auto.be.snapshot(), 'atlas')).toMatchObject({
      state: 'done',
      canRepair: false,
      repair: { auto: true, state: 'working', messages: [{ from: 'tool', text: 'Bash: tail log' }] },
    });

    // When no repair runs (e.g. repair.auto off), the card offers manual start.
    const { be, calls, on, settle } = world();
    on('GET', `${P}/jobs`, { json: [warned('w1')] });
    await be.start();
    await settle();
    let j = warnedJob(be.snapshot(), 'atlas')!;
    expect(calls.filter(c => c.path === `${P}/vms/atlas/repair`).length).toBe(1);
    expect(posts(calls)).toEqual([]);
    expect(j).toMatchObject({ state: 'done', repair: null, canRepair: true });
    on('POST', `${P}/vms/atlas/repair`, { status: 202, json: session({ jobId: 'w1', lines: [line(1, 'start', null), line(2, 'tool', 'Bash: tail log')] }) });
    be.startRepair(j.id);
    await settle();
    expect(posts(calls).map(c => c.path)).toEqual([`${P}/vms/atlas/repair`]);
    j = warnedJob(be.snapshot(), 'atlas')!;
    expect(j).toMatchObject({ canRepair: false, repair: { state: 'working', messages: [{ from: 'tool', text: 'Bash: tail log' }] } });

    // A reinstall's warnings too; a restore's have nothing for the agent, and a job without warnings nothing to fix.
    for (const [raw, can] of [[warned('w2', 'reinstall'), true], [warned('w3', 'restore'), false], [job('w4', 'atlas', 'succeeded'), undefined]] as const) {
      const w = world();
      w.on('GET', `${P}/jobs`, { json: [raw] });
      await w.be.start();
      await w.settle();
      const shown = w.be.snapshot().jobs.find(x => x.id.endsWith(raw.id))!;
      expect(shown.canRepair).toBe(can);
      w.be.startRepair(shown.id);
      await w.settle();
      expect(posts(w.calls).length).toBe(can ? 1 : 0);
    }
  });

  it('says when the run it shows started and whether the host started it by itself', async () => {
    // Finding 46: the pop-out's entry opened an analysis that had finished before the click.
    const { be, on, settle } = world();
    on('GET', `${P}/jobs`, { json: [failed()] });
    on('GET', `${P}/vms/atlas/repair`, { json: session({ automatic: true, state: 'ended', outcome: 'gave-up', started: '2026-11-13T10:01:00Z' }) });
    await be.start();
    await settle();
    const r = activeJob(be.snapshot(), 'atlas')!.repair!;
    const d = new Date('2026-11-13T10:01:00Z');
    expect(r).toMatchObject({ auto: true, at: `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` });
    expect(repairWhen(r)).toBe(`started by itself at ${r.at}`);
    expect(repairWhen({ auto: false, at: '09:30' })).toBe('started at 09:30');
  });

  it('shows "fixed" only when the session ended fixed, then on the job the engine retried', async () => {
    const { be, on, settle } = world();
    on('GET', `${P}/jobs`, { json: [failed()] });
    // The host started it itself before the page opened: it is read and followed.
    on('GET', `${P}/vms/atlas/repair`, { json: session({ automatic: true, lines: [line(1, 'text', 'Done, the cause is fixed.'), line(2, 'turn', null, 'fixed')] }) });
    await be.start();
    await settle();
    let j = activeJob(be.snapshot(), 'atlas')!;
    expect(j.repair!.state).toBe('working');
    expect(j.canRepair).toBe(false);
    on('GET', `${P}/vms/atlas/repair`, { json: session({ state: 'ended', outcome: 'fixed', retryJobId: 'p2', lines: [line(3, 'end', null, 'fixed'), line(4, 'retry', 'The provision runs again (job p2).')] }) });
    be.onEvent('repair.ended', { seq: 10, type: 'repair.ended', engine: E1, data: { id: 's1', vm: 'atlas' } });
    await settle();
    j = activeJob(be.snapshot(), 'atlas')!;
    expect(j.repair).toMatchObject({ state: 'done', outcome: 'Fixed; the job runs again' });
    expect(j.canRepair).toBe(false);
    on('GET', `${P}/jobs/p2`, { json: { ...job('p2', 'atlas', 'running'), created: '2026-11-13T11:00:00Z' } });
    on('GET', `${P}/jobs`, { json: [failed(), { ...job('p2', 'atlas', 'running'), created: '2026-11-13T11:00:00Z' }] });
    be.onEvent('job.started', { seq: 11, type: 'job.started', engine: E1, data: { id: 'p2', vm: 'atlas' } });
    await settle();
    j = activeJob(be.snapshot(), 'atlas')!;
    expect(j).toMatchObject({ state: 'running', repair: { state: 'done' } });
  });

  it('keeps each session with its own VM and engine', async () => {
    const { be, calls, on, settle } = world({ engines: [{ id: E1, name: 'orchard', url: 'https://orchard.test:8443' }, { id: E2, name: 'lab', url: 'https://lab.test:8443' }] });
    on('GET', `${P}/jobs`, { json: [failed()] });
    on('GET', `/api/engines/${E2}/api/v1/jobs`, { json: [{ ...job('f1', 'harbor', 'failed'), result: {} }] });
    // An answer that names another VM is not shown under atlas.
    on('GET', `${P}/vms/atlas/repair`, { json: session({ vm: 'harbor', state: 'waiting', lines: [line(1, 'text', 'not yours')] }) });
    on('GET', `/api/engines/${E2}/api/v1/vms/harbor/repair`, { json: session({ vm: 'harbor', state: 'waiting', lines: [line(1, 'text', 'harbor asks')] }) });
    await be.start();
    await settle();
    expect(activeJob(be.snapshot(), 'atlas')).toMatchObject({ repair: null, canRepair: true });
    const h = activeJob(be.snapshot(), 'harbor')!;
    expect(h.repair!.messages).toEqual([{ from: 'agent', text: 'harbor asks' }]);
    on('POST', `/api/engines/${E2}/api/v1/vms/harbor/repair/s1/reply`, { status: 204 });
    be.replyRepair(h.id, 'go on');
    await settle();
    expect(posts(calls).filter(c => c.path.endsWith('/reply')).map(c => c.path)).toEqual([`/api/engines/${E2}/api/v1/vms/harbor/repair/s1/reply`]);
    // An event of the other engine reads that engine's VM only.
    const before = calls.length;
    be.onEvent('repair.output', { seq: 12, type: 'repair.output', engine: E2, data: { id: 's1', vm: 'harbor' } });
    await settle();
    expect(calls.slice(before).map(c => c.path)).toEqual([`/api/engines/${E2}/api/v1/vms/harbor/repair`]);
  });

  it('forgets sessions when the engine restarts, and keeps an ended session ended against a late start answer', async () => {
    const { be, on, settle } = world();
    on('GET', `${P}/jobs`, { json: [failed()] });
    on('GET', `${P}/vms/atlas/repair`, { json: session({ state: 'waiting', lines: [line(1, 'text', 'Which?')] }) });
    await be.start();
    await settle();
    expect(activeJob(be.snapshot(), 'atlas')!.repair!.state).toBe('asking');
    on('GET', `${P}/vms/atlas/repair`, { status: 404, json: { title: 'none', status: 404, code: 'no-repair' } });
    be.onEvent('engine.reset', { seq: 20, type: 'engine.reset', engine: E1, data: null });
    await settle();
    await settle();
    expect(activeJob(be.snapshot(), 'atlas')).toMatchObject({ repair: null, canRepair: true });
    // An answer that still says working (a start's, sent before the end) arrives after the end was read.
    const ended = session({ state: 'ended', outcome: 'error', lines: [line(1, 'end', 'agent failed', 'error')] });
    on('GET', `${P}/vms/atlas/repair/s1`, { json: ended });
    be.onEvent('repair.ended', { seq: 21, type: 'repair.ended', engine: E1, data: { id: 's1', vm: 'atlas' } });
    await settle();
    expect(activeJob(be.snapshot(), 'atlas')!.repair).toMatchObject({ state: 'gave-up', outcome: 'Not fixed' });
    on('POST', `${P}/vms/atlas/repair`, { status: 202, json: session({ state: 'working', lines: [] }) });
    be.startRepair(activeJob(be.snapshot(), 'atlas')!.id);
    await settle();
    expect(activeJob(be.snapshot(), 'atlas')!.repair!.state).toBe('gave-up');
  });

  it('follows the session the host started meanwhile instead of starting a second', async () => {
    const { be, calls, on, settle } = world();
    on('GET', `${P}/jobs`, { json: [failed()] });
    on('POST', `${P}/vms/atlas/repair`, { status: 409, json: { title: 'running', status: 409, code: 'repair-running', sessionId: 's9' } });
    on('GET', `${P}/vms/atlas/repair/s9`, { json: session({ id: 's9', lines: [line(1, 'text', 'Looking')] }) });
    await be.start();
    await settle();
    be.startRepair(activeJob(be.snapshot(), 'atlas')!.id);
    await settle();
    expect(posts(calls).map(c => c.path)).toEqual([`${P}/vms/atlas/repair`]);
    expect(activeJob(be.snapshot(), 'atlas')!.repair!.messages).toEqual([{ from: 'agent', text: 'Looking' }]);
    expect(be.snapshot().notice).toBeNull();
  });

  it('switches repair.auto on a host the user administers, and reads it from the host configuration', async () => {
    const { be, calls, on, settle } = world({ engines: [{ id: E1, name: 'orchard', url: 'https://orchard.test:8443' }, { id: E2, name: 'lab', url: 'https://lab.test:8443' }] });
    on('GET', `${P}/host/config`, { json: { repair: { auto: true, source: 'default', updatedAt: null } } });
    on('PUT', `${P}/host/config`, { status: 200, json: {} });
    await be.start();
    expect(be.snapshot().hosts.find(h => h.id === E1)!.repairAuto).toBe(true);
    expect(be.snapshot().hosts.find(h => h.id === E2)!.repairAuto).toBeUndefined();
    be.setRepairAuto(E2, false);
    be.setRepairAuto(E1, false);
    await settle();
    expect(posts(calls).map(c => [c.path, c.body])).toEqual([[`${P}/host/config`, { repair: { auto: false, chat: false } }]]);
  });

  it('switches repair.chat (the repair in Construct\'s chat instead of T3 Code) and keeps repair.auto', async () => {
    const { be, calls, on, settle } = world();
    on('GET', `${P}/host/config`, { json: { repair: { auto: false, chat: false, source: 'default', updatedAt: null } } });
    on('PUT', `${P}/host/config`, { status: 200, json: {} });
    await be.start();
    expect(be.snapshot().hosts.find(h => h.id === E1)).toMatchObject({ repairAuto: false, repairChat: false });
    be.setRepairChat(E1, true);
    await settle();
    expect(posts(calls).map(c => [c.path, c.body])).toEqual([[`${P}/host/config`, { repair: { auto: false, chat: true } }]]);
    expect(be.snapshot().notice?.text).toBe('The repair runs in Construct\'s chat');
  });

  it('shows a repair that runs as a T3 Code thread and opens T3 Code on that thread', async () => {
    const { be, calls, on, settle } = world();
    const thread = { environmentId: 'env-1', threadId: 't-1', title: 'Construct repair: provision failed' };
    on('GET', `${P}/jobs`, { json: [failed()] });
    on('GET', `${P}/vms/atlas/repair`, { json: session({ agent: 't3', via: 't3', t3Thread: thread, state: 'waiting', lines: [line(1, 'start', null), line(2, 'text', 'Retry, or switch the mirror?'), line(3, 'turn', null, 'question')] }) });
    on('POST', `/api/connections/${E1}/atlas/open`, { json: { what: 't3', alias: 'atlas', kind: 'desktop', threadOpened: true } });
    await be.start();
    await settle();
    const r = activeJob(be.snapshot(), 'atlas')!.repair!;
    expect(r).toMatchObject({ agent: 'T3 Code', state: 'asking', t3Thread: thread, messages: [{ from: 'agent', text: 'Retry, or switch the mirror?' }] });

    be.open('atlas', 't3', r.t3Thread!);
    await settle();
    expect(posts(calls).filter(c => c.path.endsWith('/open')).map(c => c.body)).toEqual([{ what: 't3', environmentId: 'env-1', threadId: 't-1' }]);
    expect(be.snapshot().notice?.text).toBe('T3 Code opens on the repair thread');
    // T3 Code on the web cannot be sent to the thread: the notice names it.
    on('POST', `/api/connections/${E1}/atlas/open`, { json: { what: 't3', alias: 'atlas', kind: 'forwarded', threadOpened: false } });
    be.open('atlas', 't3', r.t3Thread!);
    await settle();
    expect(be.snapshot().notice?.text).toBe('T3 Code opens; the repair is the thread "Construct repair: provision failed"');
  });
});

describe('ApiBackend Windows sign-in', () => {
  const windows = (w: ReturnType<typeof world>) => w.on('GET', '/api/device/features', { json: { platform: 'windows', notifications: true, microphone: true, share: true, startWithOs: true, shell: true } });

  it('adds a remote host with Windows sign-in only where the device runs Windows', async () => {
    const w = world();
    windows(w);
    w.on('POST', '/api/engines/probe', { json: { url: 'https://lab.test:8443', pin: 'P2', status: 'ok', known: null } });
    w.on('POST', '/api/engines', { json: { id: E2, name: 'lab', url: 'https://lab.test:8443', pin: 'P2', engineId: null, enrolled: true, signedIn: true, store: false } });
    w.on('GET', `/api/engines/${E2}/api/v1/vm-defaults`, { json: { recommendedRamGb: 8, recommendedDiskGb: 64 } });
    w.on('POST', `/api/engines/${E2}/api/v1/vms`, { status: 202, json: { jobId: 'c1' } });
    await w.be.start();
    expect(w.be.snapshot().na).not.toContain('windows-sign-in');
    expect(w.be.createVm({ where: 'remote', name: 'quill', hostAddress: 'https://lab.test:8443', signIn: 'windows', token: 'ignored', pin: 'P2' })).toBe('quill');
    await w.settle();
    expect(posts(w.calls).find(c => c.path === '/api/engines')!.body).toEqual({ address: 'https://lab.test:8443', pin: 'P2', userToken: null, windowsSignIn: true });
  });

  it('never sends Windows sign-in from a device that is not Windows, in a create or a first run', async () => {
    const w = world({ registered: false, engines: [] });
    w.on('POST', '/api/engines/probe', { json: { url: 'https://lab.test:8443', pin: 'P2', status: 'ok', known: null } });
    await w.be.start();
    expect(w.be.snapshot().na).toContain('windows-sign-in');
    w.be.firstRunStart({ how: 'setup', address: 'https://lab.test:8443', deviceName: 'laptop', signIn: 'windows', pin: 'P2' });
    await w.settle();
    expect(posts(w.calls)).toEqual([]);
    expect(w.be.snapshot().firstRun?.problem).toBe('Windows sign-in works on Windows only');
    expect(w.be.createVm({ where: 'remote', name: 'quill', hostAddress: 'https://lab.test:8443', signIn: 'windows', pin: 'P2' })).toBeNull();
    await w.settle();
    expect(posts(w.calls)).toEqual([]);
  });

  it('sets up the first device with Windows sign-in on Windows', async () => {
    const w = world({ registered: false, engines: [] });
    windows(w);
    w.on('POST', '/api/engines/probe', { json: { url: 'https://lab.test:8443', pin: 'P2', status: 'ok', known: null } });
    w.on('POST', '/api/engines', { json: { id: E2, name: 'lab', url: 'https://lab.test:8443', pin: 'P2', engineId: null, enrolled: false, signedIn: true, store: false } });
    w.on('POST', '/api/device/setup', { json: { recoveryCode: 'ABCD-EFGH', issue: 1 } });
    await w.be.start();
    w.be.firstRunStart({ how: 'setup', address: 'https://lab.test:8443', deviceName: 'laptop', signIn: 'windows', token: 'not sent', pin: 'P2' });
    await w.settle();
    expect(posts(w.calls).map(c => [c.path, c.body])).toEqual([
      ['/api/engines/probe', { address: 'https://lab.test:8443' }],
      ['/api/engines', { address: 'https://lab.test:8443', pin: 'P2', userToken: null, windowsSignIn: true }],
      ['/api/device/setup', { engine: E2, deviceName: 'laptop' }],
    ]);
  });
});

describe('ApiBackend one-time upgrade', () => {
  type Steps = Record<'engine' | 'recovery' | 'close' | 'convert', string>;
  const view = (st: Partial<Steps>, o: Record<string, unknown> = {}) => ({
    legacy: true, stage: 'new',
    steps: (['engine', 'recovery', 'close', 'convert'] as const).map(id => ({ id, state: st[id] ?? 'todo', message: null })),
    found: { installFolder: 'C:\\old', otherInstallFolders: [], localVms: ['atlas'], remoteVms: ['harbor'], hosts: [], profiles: ['webshop'], unmergedChanges: 0, vault: true, backupKeys: 1, upstream: false, channel: 'stable', stayOld: [] },
    storeEngine: E1, localEngine: E1, items: [], notes: [], oldWriters: [], running: false, error: null, oldHosts: [], ...o,
  });

  it('shows nothing of it where the agent has no upgrade or the install is converted', async () => {
    const a = world();
    await a.be.start();
    expect(a.be.snapshot().upgrade).toBeNull();
    const b = world();
    b.on('GET', '/api/upgrade', { json: view({ engine: 'done', recovery: 'done', close: 'done', convert: 'done' }, { stage: 'converted' }) });
    await b.be.start();
    expect(b.be.snapshot().upgrade).toBeNull();
    expect(b.be.snapshot().vms.length).toBeGreaterThan(0);
  });

  it('walks the agent\'s steps in their order; the code leaves the state when kept; the convert waits for the old programs', async () => {
    const { be, calls, on, settle } = world({ registered: false });
    on('GET', '/api/upgrade', { json: view({}) });
    await be.start();
    // The dialog stands in for the first run of an unregistered device.
    expect(be.snapshot().firstRun).toBeNull();
    expect(be.snapshot().upgrade).toMatchObject({ step: 'engine', running: false, error: null, found: { vms: ['atlas', 'harbor'], profiles: 1, vault: true } });
    on('POST', '/api/upgrade/engine', () => {
      on('GET', '/api/upgrade', { json: view({ engine: 'done' }) });
      return { status: 202, json: view({ engine: 'running' }, { running: true }) };
    });
    be.upgradeNext();
    await settle();
    expect(be.snapshot().upgrade?.step).toBe('recovery');
    // No name: nothing is sent.
    be.upgradeNext({ deviceName: ' ' });
    await settle();
    expect(be.snapshot().upgrade?.error).toBe('Name this device');
    expect(posts(calls).map(c => c.path)).toEqual(['/api/upgrade/engine']);
    on('POST', '/api/device/setup', () => {
      on('GET', '/api/state', { json: { device: { id: 'd1', name: 'laptop', account: 'acct1', registered: true, storeEngine: E1, protection: 'file', protectionWeak: true, recoveryUnconfirmed: true }, engines: [], pairing: null } });
      on('GET', '/api/upgrade', { json: view({ engine: 'done' }) });
      return { json: { recoveryCode: 'ABCD-EFGH-JKMN', issue: 1 } };
    });
    on('POST', '/api/device/recovery-code/kept', () => {
      on('GET', '/api/upgrade', { json: view({ engine: 'done', recovery: 'done', close: 'todo' }, { oldWriters: ['VS Code'] }) });
      return { status: 204 };
    });
    be.upgradeNext({ deviceName: 'laptop' });
    await settle();
    expect(posts(calls).at(-1)).toMatchObject({ path: '/api/device/setup', body: { engine: E1, deviceName: 'laptop' } });
    // The code stays on screen until the user says it is kept; an event issues no new one.
    expect(be.snapshot().upgrade).toMatchObject({ step: 'recovery', code: ['ABCD', 'EFGH', 'JKMN'] });
    be.onEvent('upgrade', { seq: 1, type: 'upgrade', engine: null, data: null });
    await settle();
    expect(be.snapshot().upgrade?.step).toBe('recovery');
    be.upgradeNext();
    await settle();
    expect(be.snapshot().upgrade).toMatchObject({ step: 'close', code: null, writers: ['VS Code'] });
    expect(JSON.stringify(be.snapshot())).not.toContain('EFGH');
    // At the close step nothing starts the conversion.
    be.upgradeNext();
    await settle();
    expect(posts(calls).some(c => c.path === '/api/upgrade/convert')).toBe(false);
    // VS Code closed, then opened again before Move over: the agent's list decides, nothing is sent.
    on('GET', '/api/upgrade', { json: view({ engine: 'done', recovery: 'done', close: 'done' }) });
    be.onEvent('upgrade', { seq: 2, type: 'upgrade', engine: null, data: null });
    await settle();
    expect(be.snapshot().upgrade?.step).toBe('convert');
    on('GET', '/api/upgrade/writers', { json: { open: ['VS Code'] } });
    be.upgradeNext();
    await settle();
    expect(posts(calls).some(c => c.path === '/api/upgrade/convert')).toBe(false);
    expect(be.snapshot().upgrade?.error).toBe('Close these first: VS Code');
    on('GET', '/api/upgrade/writers', { json: { open: [] } });
    on('POST', '/api/upgrade/convert', () => {
      on('GET', '/api/upgrade', { json: view({ engine: 'done', recovery: 'done', close: 'done', convert: 'running' }, { running: true, stage: 'converting' }) });
      return { status: 202, json: view({ convert: 'running' }, { running: true }) };
    });
    be.upgradeNext();
    await settle();
    expect(be.snapshot().upgrade).toMatchObject({ step: 'convert', running: true, error: null });
    be.onEvent('upgrade', { seq: 3, type: 'upgrade', engine: null, data: { id: 'profiles', label: 'Projects', state: 'done', message: '1 copied' } });
    await settle();
    expect(be.snapshot().upgrade?.items).toEqual([{ id: 'profiles', name: 'Projects', state: 'done', count: '1 copied', pct: 0 }]);
    // Converted: the normal screens load.
    on('GET', '/api/upgrade', { json: view({ engine: 'done', recovery: 'done', close: 'done', convert: 'done' }, { stage: 'converted' }) });
    on('GET', '/api/state', { json: { device: { id: 'd1', name: 'laptop', account: 'acct1', registered: true, storeEngine: E1, protection: 'file', protectionWeak: true }, engines: [{ id: E1, name: 'orchard', url: 'https://orchard.test:8443', pin: 'AB', engineId: 'x', enrolled: true, signedIn: true, store: true }], pairing: null } });
    be.onEvent('upgrade', { seq: 4, type: 'upgrade', engine: null, data: null });
    await settle();
    await settle();
    expect(be.snapshot().upgrade).toBeNull();
    expect(be.snapshot().vms.map(v => v.name)).toContain('atlas');
    expect(posts(calls).map(c => c.path)).toEqual(['/api/upgrade/engine', '/api/device/setup', '/api/device/recovery-code/kept', '/api/upgrade/convert']);
    expect(calls.every(c => !c.query.includes('ABCD'))).toBe(true);
  });

  it('after a reload before the code was confirmed, shows a newly issued code; the conversion waits for the confirm', async () => {
    const { be, calls, on, settle } = world({ unconfirmed: true });
    on('GET', '/api/upgrade', { json: view({ engine: 'done' }) });
    on('POST', '/api/device/recovery-code/again', { json: { recoveryCode: 'WXYZ-QRST', issue: 2 } });
    await be.start();
    await settle();
    expect(be.snapshot().upgrade).toMatchObject({ step: 'recovery', code: ['WXYZ', 'QRST'] });
    expect(posts(calls).map(c => c.path)).toEqual(['/api/device/recovery-code/again']);
    be.onEvent('upgrade', { seq: 1, type: 'upgrade', engine: null, data: null });
    await settle();
    expect(posts(calls).map(c => c.path)).toEqual(['/api/device/recovery-code/again']);
    // The confirm fails: the code and the step stay, with the error.
    on('POST', '/api/device/recovery-code/kept', { status: 500, json: { title: 'The agent could not save it' } });
    be.upgradeNext();
    await settle();
    expect(be.snapshot().upgrade).toMatchObject({ step: 'recovery', code: ['WXYZ', 'QRST'], error: 'The agent could not save it' });
    on('POST', '/api/device/recovery-code/kept', () => {
      on('GET', '/api/upgrade', { json: view({ engine: 'done', recovery: 'done', close: 'done' }, { oldHosts: ['old.example'] }) });
      return { status: 204 };
    });
    be.upgradeNext();
    await settle();
    // The shared host still on the old stack is named before the conversion.
    expect(be.snapshot().upgrade).toMatchObject({ step: 'convert', code: null, oldHosts: ['old.example'] });
    expect(JSON.stringify(be.snapshot())).not.toContain('QRST');
    expect(posts(calls).map(c => [c.path, c.body])).toEqual([['/api/device/recovery-code/again', undefined], ['/api/device/recovery-code/kept', { issue: 2 }], ['/api/device/recovery-code/kept', { issue: 2 }]]);
  });

  // A page that is not shown (the tray's pre-warmed pop-out) must not replace the code another window shows.
  const hiddenDocument = () => {
    const doc = Object.assign(new EventTarget(), { hidden: true });
    vi.stubGlobal('document', doc);
    return {
      show: () => { doc.hidden = false; doc.dispatchEvent(new Event('visibilitychange')); },
      hide: () => { doc.hidden = true; doc.dispatchEvent(new Event('visibilitychange')); },
    };
  };
  const unconfirmedState = { json: { device: { id: 'd1', name: 'laptop', account: 'acct1', registered: true, storeEngine: E1, protection: 'file', protectionWeak: true, recoveryUnconfirmed: true }, engines: [], pairing: null } };
  afterEach(() => { vi.unstubAllGlobals(); });

  it('a hidden page issues no new code; once it shows, it issues one if the code is still unconfirmed', async () => {
    const page = hiddenDocument();
    const { be, calls, on, settle } = world({ unconfirmed: true });
    on('GET', '/api/upgrade', { json: view({ engine: 'done' }) });
    on('POST', '/api/device/recovery-code/again', { json: { recoveryCode: 'WXYZ-QRST', issue: 2 } });
    await be.start();
    await settle();
    // The setup in the visible window broadcasts an "agent" event: the hidden page reloads but asks for nothing.
    be.onEvent('agent', { seq: 1, type: 'agent', engine: null, data: null });
    be.onEvent('upgrade', { seq: 2, type: 'upgrade', engine: null, data: null });
    await settle();
    expect(posts(calls).map(c => c.path)).toEqual([]);
    expect(be.snapshot().upgrade?.code ?? null).toBeNull();
    page.show();
    await settle();
    expect(posts(calls).map(c => c.path)).toEqual(['/api/device/recovery-code/again']);
    expect(be.snapshot().upgrade).toMatchObject({ step: 'recovery', code: ['WXYZ', 'QRST'] });
  });

  it('a hidden page that shows after the code was confirmed elsewhere issues nothing', async () => {
    const page = hiddenDocument();
    const { be, calls, on, settle } = world({ unconfirmed: true });
    on('POST', '/api/device/recovery-code/again', { json: { recoveryCode: 'WXYZ-QRST', issue: 2 } });
    await be.start();
    await settle();
    expect(posts(calls).map(c => c.path)).toEqual([]);
    // The visible window's user confirmed the code meanwhile.
    on('GET', '/api/state', { json: { device: { id: 'd1', name: 'laptop', account: 'acct1', registered: true, storeEngine: E1, protection: 'file', protectionWeak: true, recoveryUnconfirmed: false }, engines: [], pairing: null } });
    page.show();
    await settle();
    expect(posts(calls).map(c => c.path)).toEqual([]);
  });

  it('a hidden first-run page issues its code only once it shows', async () => {
    const page = hiddenDocument();
    const { be, calls, on, settle } = world({ unconfirmed: true });
    on('POST', '/api/device/recovery-code/again', { json: { recoveryCode: 'WXYZ-QRST', issue: 2 } });
    await be.start();
    await settle();
    expect(posts(calls).map(c => c.path)).toEqual([]);
    page.show();
    await settle();
    expect(posts(calls).map(c => c.path)).toEqual(['/api/device/recovery-code/again']);
    expect(be.snapshot().firstRun).toMatchObject({ step: 'code', code: ['WXYZ', 'QRST'] });
  });

  it('a first-run code replaced while the page is hidden is cleared, and the new one is issued once it shows', async () => {
    const page = hiddenDocument();
    page.show();
    const { be, calls, on, settle } = world({ unconfirmed: true });
    on('POST', '/api/device/recovery-code/again', { json: { recoveryCode: 'WXYZ-QRST', issue: 2 } });
    await be.start();
    await settle();
    expect(be.snapshot().firstRun).toMatchObject({ step: 'code', code: ['WXYZ', 'QRST'] });
    // Another window asked for a newer code; this page is put away before its user confirms the old one.
    on('POST', '/api/device/recovery-code/kept', { status: 409, json: { title: 'A newer recovery code was issued since; this one no longer works.', code: 'code-replaced' } });
    on('POST', '/api/device/recovery-code/again', { json: { recoveryCode: 'MNPQ-RSTV', issue: 4 } });
    page.hide();
    be.firstRunNext();
    await settle();
    expect(posts(calls).map(c => c.path)).toEqual(['/api/device/recovery-code/again', '/api/device/recovery-code/kept']);
    // The replaced code is gone and the step is not stuck busy.
    expect(be.snapshot().firstRun).toMatchObject({ step: 'code', code: null, busy: false });
    page.show();
    await settle();
    expect(posts(calls).map(c => c.path)).toEqual(['/api/device/recovery-code/again', '/api/device/recovery-code/kept', '/api/device/recovery-code/again']);
    expect(be.snapshot().firstRun).toMatchObject({ step: 'code', code: ['MNPQ', 'RSTV'], busy: false });
  });

  it('a disposed page issues nothing when it shows', async () => {
    const page = hiddenDocument();
    const { be, calls, on, settle } = world({ unconfirmed: true });
    on('POST', '/api/device/recovery-code/again', { json: { recoveryCode: 'WXYZ-QRST', issue: 2 } });
    await be.start();
    await settle();
    be.dispose();
    page.show();
    await settle();
    expect(posts(calls)).toEqual([]);
    expect(calls.filter(c => c.path === '/api/state')).toHaveLength(1);
  });

  it('an upgrade page hidden while it reads the state defers the reissue instead of posting', async () => {
    const page = hiddenDocument();
    const { be, calls, on, settle } = world({ unconfirmed: true });
    on('GET', '/api/upgrade', { json: view({ engine: 'done' }) });
    on('POST', '/api/device/recovery-code/again', { json: { recoveryCode: 'WXYZ-QRST', issue: 2 } });
    await be.start();
    await settle();
    // The page shows; while the reissue reads the state, it is put away again.
    let hideOnRead = true;
    on('GET', '/api/state', () => {
      if (hideOnRead) { hideOnRead = false; page.hide(); }
      return unconfirmedState;
    });
    page.show();
    await settle();
    expect(posts(calls)).toEqual([]);
    expect(be.snapshot().upgrade?.code ?? null).toBeNull();
    page.show();
    await settle();
    expect(posts(calls).map(c => c.path)).toEqual(['/api/device/recovery-code/again']);
    expect(be.snapshot().upgrade).toMatchObject({ step: 'recovery', code: ['WXYZ', 'QRST'] });
  });

  it('shows the current code when another window replaced the one on screen, and never confirms the replaced one', async () => {
    const { be, calls, on, settle } = world({ unconfirmed: true });
    on('GET', '/api/upgrade', { json: view({ engine: 'done' }) });
    on('POST', '/api/device/recovery-code/again', { json: { recoveryCode: 'WXYZ-QRST', issue: 2 } });
    await be.start();
    await settle();
    on('POST', '/api/device/recovery-code/kept', { status: 409, json: { title: 'A newer recovery code was issued since; this one no longer works.', code: 'code-replaced' } });
    on('POST', '/api/device/recovery-code/again', { json: { recoveryCode: 'MNPQ-RSTV', issue: 4 } });
    be.upgradeNext();
    await settle();
    await settle();
    expect(be.snapshot().upgrade).toMatchObject({ step: 'recovery', code: ['MNPQ', 'RSTV'] });
    on('POST', '/api/device/recovery-code/kept', () => {
      on('GET', '/api/upgrade', { json: view({ engine: 'done', recovery: 'done' }) });
      return { status: 204 };
    });
    be.upgradeNext();
    await settle();
    expect(posts(calls).filter(c => c.path.endsWith('/kept')).map(c => c.body)).toEqual([{ issue: 2 }, { issue: 4 }]);
    expect(be.snapshot().upgrade).toMatchObject({ step: 'close', code: null });
  });

  it('issues no code at the recovery step before the setup', async () => {
    const { be, calls, on, settle } = world({ registered: false });
    on('GET', '/api/upgrade', { json: view({ engine: 'done' }) });
    await be.start();
    await settle();
    expect(be.snapshot().upgrade).toMatchObject({ step: 'recovery', code: null });
    expect(posts(calls)).toEqual([]);
  });

  it('shows the normal screens at once after the conversion, its notes as a card until put away (R9)', async () => {
    const { be, calls, on, settle } = world();
    const done = { engine: 'done', recovery: 'done', close: 'done', convert: 'done' };
    on('GET', '/api/upgrade', { json: view(done, { stage: 'converted', notes: ['The VM far was not reached; it is moved on the next run.'], oldHosts: ['old.example'] }) });
    await be.start();
    // No gate: the pop-out and the window show the VMs at once.
    expect(be.snapshot().upgrade).toBeNull();
    expect(be.snapshot().vms.map(v => v.name)).toContain('atlas');
    expect(be.snapshot().movedNotes).toEqual(['The VM far was not reached; it is moved on the next run.']);
    on('POST', '/api/upgrade/notes/read', () => {
      on('GET', '/api/upgrade', { json: view(done, { stage: 'converted' }) });
      return { json: view(done, { stage: 'converted' }) };
    });
    be.readMovedNotes();
    await settle();
    expect(posts(calls).map(c => c.path)).toEqual(['/api/upgrade/notes/read']);
    expect(be.snapshot().movedNotes).toEqual([]);
    // The agent's event after it (another surface put them away) changes nothing more.
    be.onEvent('upgrade', null);
    await settle();
    expect(be.snapshot().movedNotes).toEqual([]);
    expect(be.snapshot().upgrade).toBeNull();
  });

  it('leaves the dialog for the normal screens the moment the conversion ends, without a notes page', async () => {
    const { be, on, settle } = world();
    const done = { engine: 'done', recovery: 'done', close: 'done', convert: 'done' };
    on('GET', '/api/upgrade', { json: view({ ...done, convert: 'running' }, { running: true, stage: 'converting' }) });
    await be.start();
    expect(be.snapshot().upgrade).toMatchObject({ step: 'convert', running: true });
    on('GET', '/api/upgrade', { json: view(done, { stage: 'converted', notes: ['Open vault leases end with the upgrade: a VM that needs a secret again asks for it again.'] }) });
    be.onEvent('upgrade', null);
    await settle();
    await settle();
    expect(be.snapshot().upgrade).toBeNull();
    expect(be.snapshot().movedNotes).toHaveLength(1);
    expect(be.snapshot().vms.map(v => v.name)).toContain('atlas');
  });

  it('shows a running step\'s one bar and a reprovision row\'s own percentage (R2, R7)', async () => {
    const { be, on, settle } = world({ registered: false });
    on('GET', '/api/upgrade', { json: view({ engine: 'running' }, { running: true, progress: { percent: 34, label: 'Downloading engine' } }) });
    await be.start();
    expect(be.snapshot().upgrade).toMatchObject({ step: 'engine', running: true, progress: { pct: 34, label: 'Downloading engine' } });
    // The setup's progress arrives as engine-setup events while the step runs.
    on('GET', '/api/upgrade', { json: view({ engine: 'running' }, { running: true, progress: { percent: 60, label: 'Installing' } }) });
    be.onEvent('engine-setup', null);
    await settle();
    expect(be.snapshot().upgrade?.progress).toEqual({ pct: 60, label: 'Installing' });

    const items = [{ id: 'vm:atlas', label: 'VM atlas', state: 'done', message: 'Switched over' },
      { id: 'reprovision:atlas', label: 'Reprovision atlas', state: 'running', message: 'Installing packages', percent: 15 }];
    on('GET', '/api/upgrade', { json: view({ engine: 'done', recovery: 'done', close: 'done', convert: 'running' },
      { running: true, stage: 'converting', items, progress: { percent: 33, label: 'Reprovision atlas' } }) });
    be.onEvent('upgrade', null);
    await settle();
    const u = be.snapshot().upgrade!;
    expect(u.progress).toEqual({ pct: 33, label: 'Reprovision atlas' });
    expect(u.items.find(i => i.id === 'reprovision:atlas')).toMatchObject({ state: 'running', count: 'Installing packages', pct: 15 });
  });

  it('names the VMs that stay on their host\'s old Construct (R1)', async () => {
    const { be, on } = world({ registered: false });
    on('GET', '/api/upgrade', { json: view({}, { found: { installFolder: 'C:\\old', otherInstallFolders: [], localVms: ['atlas'], remoteVms: ['harbor'], hosts: [], profiles: [],
      unmergedChanges: 0, vault: false, backupKeys: 0, upstream: false, channel: 'stable', stayOld: ['harbor'] } }) });
    await be.start();
    expect(be.snapshot().upgrade?.found).toMatchObject({ vms: ['atlas', 'harbor'], stayOld: ['harbor'] });
  });

  it('resumes at the step the agent reports after a reload, and runs nothing while a step runs', async () => {
    const { be, calls, on } = world();
    on('GET', '/api/upgrade', { json: view({ engine: 'done', recovery: 'done', close: 'done', convert: 'running' }, { running: true, stage: 'converting' }) });
    await be.start();
    expect(be.snapshot().upgrade).toMatchObject({ step: 'convert', running: true, code: null });
    be.upgradeNext();
    expect(posts(calls)).toEqual([]);
    // Engines are not read while the dialog holds the screen.
    expect(calls.some(c => c.path.startsWith('/api/engines/'))).toBe(false);
  });

  it('shows a failed step\'s error in place and retries that step', async () => {
    const { be, calls, on, settle } = world({ registered: false, engines: [] });
    on('GET', '/api/upgrade', { json: view({}, { error: 'The engine installer ended with exit code 1; see its window for why, then retry.' }) });
    on('POST', '/api/upgrade/engine', { status: 202, json: view({ engine: 'running' }, { running: true }) });
    await be.start();
    expect(be.snapshot().upgrade).toMatchObject({ step: 'engine', error: 'The engine installer ended with exit code 1; see its window for why, then retry.' });
    be.upgradeNext({ deviceName: 'laptop' });
    await settle();
    expect(posts(calls).map(c => c.path)).toEqual(['/api/upgrade/engine']);
  });
});

describe('ApiBackend engine on this PC', () => {
  const E9 = 'cccccccccccc';
  const host = (w: ReturnType<typeof world>, engineHost = true) =>
    w.on('GET', '/api/device/features', { json: { platform: 'windows', notifications: true, microphone: true, share: true, startWithOs: true, shell: true, engineHost } });
  const setupView = (state: string, o: Record<string, unknown> = {}) => ({ json: { available: true, state, message: null, engine: null, ...o } });
  const pc = { id: E9, name: 'This PC', url: 'https://127.0.0.1:7462', pin: 'P9', engineId: null, enrolled: false, signedIn: true, store: false };

  it('offers This PC on a device that can host an engine and has none; it sets the engine up, then the device against exactly it', async () => {
    const w = world({ registered: false, engines: [] });
    host(w);
    w.on('GET', '/api/engines/local', { status: 204 });
    w.on('GET', '/api/engines/local/setup', setupView('idle'));
    w.on('POST', '/api/engines/local/setup', () => {
      w.on('GET', '/api/engines/local/setup', setupView('running', { progress: { percent: 20, label: 'Downloading engine' } }));
      return { status: 202, ...setupView('running') };
    });
    w.on('POST', '/api/device/setup', { json: { recoveryCode: 'ABCD-EFGH', issue: 1 } });
    await w.be.start();
    expect(w.be.snapshot().firstRun).toMatchObject({ step: 'start', thisPc: 'setup', restart: null, localAddress: null });
    w.be.firstRunStart({ how: 'setup', where: 'this-pc', address: 'ignored', deviceName: ' laptop ', token: 'ignored' });
    await w.settle();
    // While it runs nothing else is sent; its event ends the wait. Its bar shows meanwhile (R2).
    expect(posts(w.calls).map(c => c.path)).toEqual(['/api/engines/local/setup']);
    expect(w.be.snapshot().firstRun).toMatchObject({ busy: true, progress: { pct: 20, label: 'Downloading engine' } });
    w.on('GET', '/api/state', { json: { device: { id: 'd1', name: '', account: null, registered: false, storeEngine: null, protection: 'file', protectionWeak: true }, engines: [pc], pairing: null } });
    w.on('GET', '/api/engines/local/setup', setupView('done', { engine: E9 }));
    w.be.onEvent('engine-setup', { seq: 1, type: 'engine-setup', engine: null, data: null });
    await w.settle();
    await w.settle();
    expect(posts(w.calls).map(c => [c.path, c.body])).toEqual([['/api/engines/local/setup', undefined], ['/api/device/setup', { engine: E9, deviceName: 'laptop' }]]);
    expect(w.be.snapshot().firstRun).toMatchObject({ step: 'code', code: ['ABCD', 'EFGH'], busy: false, progress: null });
    expect(posts(w.calls).some(c => c.path === '/api/engines' || c.path === '/api/engines/probe')).toBe(false);
  });

  it('when Windows must restart: says so, restarts only on the click, and later leaves the step to continue', async () => {
    const w = world({ registered: false, engines: [] });
    host(w);
    w.on('GET', '/api/engines/local', { status: 204 });
    w.on('GET', '/api/engines/local/setup', setupView('idle'));
    w.on('POST', '/api/engines/local/setup', () => {
      w.on('GET', '/api/engines/local/setup', setupView('restart', { message: 'Windows must restart to turn on Hyper-V.' }));
      return { status: 202, ...setupView('running') };
    });
    w.on('POST', '/api/device/restart', { status: 202 });
    await w.be.start();
    w.be.firstRunStart({ how: 'setup', where: 'this-pc', address: '', deviceName: 'laptop' });
    await w.settle();
    expect(w.be.snapshot().firstRun).toMatchObject({ step: 'start', busy: false, problem: null, restart: 'Windows must restart to turn on Hyper-V.' });
    expect(posts(w.calls).map(c => c.path)).toEqual(['/api/engines/local/setup']);
    w.be.restartForEngine(false);
    expect(w.be.snapshot().firstRun?.restart).toBeNull();
    expect(posts(w.calls).map(c => c.path)).toEqual(['/api/engines/local/setup']);
    // Running it again (after the restart, or not) asks again; Restart now is the agent's restart.
    w.be.firstRunStart({ how: 'setup', where: 'this-pc', address: '', deviceName: 'laptop' });
    await w.settle();
    expect(w.be.snapshot().firstRun?.restart).toBe('Windows must restart to turn on Hyper-V.');
    w.be.restartForEngine(true);
    await w.settle();
    expect(posts(w.calls).map(c => c.path)).toEqual(['/api/engines/local/setup', '/api/engines/local/setup', '/api/device/restart']);
  });

  it('shows the installer\'s reason in place with Retry when the setup failed', async () => {
    const w = world({ registered: false, engines: [] });
    host(w);
    w.on('GET', '/api/engines/local', { status: 204 });
    w.on('GET', '/api/engines/local/setup', setupView('failed', { message: 'Hyper-V could not be enabled on this Windows Home edition.' }));
    w.on('POST', '/api/engines/local/setup', { status: 202, ...setupView('running') });
    await w.be.start();
    w.be.firstRunStart({ how: 'setup', where: 'this-pc', address: '', deviceName: 'laptop' });
    await w.settle();
    expect(w.be.snapshot().firstRun).toMatchObject({ step: 'start', busy: false, restart: null, problem: 'Hyper-V could not be enabled on this Windows Home edition.' });
    expect(posts(w.calls).some(c => c.path === '/api/device/setup')).toBe(false);
  });

  it('uses the engine this agent set up already, without a second install', async () => {
    const w = world({ registered: false, engines: [] });
    host(w);
    w.on('GET', '/api/engines/local', { json: { url: 'https://127.0.0.1:7462', pin: 'P9', status: 'ok', known: E9 } });
    w.on('GET', '/api/state', { json: { device: { id: 'd1', name: '', account: null, registered: false, storeEngine: null, protection: 'file', protectionWeak: true }, engines: [pc], pairing: null } });
    w.on('POST', '/api/device/setup', { json: { recoveryCode: 'ABCD-EFGH', issue: 1 } });
    await w.be.start();
    expect(w.be.snapshot().firstRun).toMatchObject({ thisPc: 'known', localAddress: 'https://127.0.0.1:7462' });
    w.be.firstRunStart({ how: 'setup', where: 'this-pc', address: '', deviceName: 'laptop' });
    await w.settle();
    expect(posts(w.calls).map(c => [c.path, c.body])).toEqual([['/api/device/setup', { engine: E9, deviceName: 'laptop' }]]);
  });

  it('keeps today\'s fields where another engine runs on this PC, or where the device cannot host one', async () => {
    const a = world({ registered: false, engines: [] });
    host(a);
    a.on('GET', '/api/engines/local', { json: { url: 'https://127.0.0.1:7462', pin: 'P1', status: 'ok', known: null } });
    await a.be.start();
    expect(a.be.snapshot().firstRun).toMatchObject({ thisPc: null, localAddress: 'https://127.0.0.1:7462' });
    // Known to the agent but without a sign-in there (a cancelled pairing): today's fields too.
    const k = world({ registered: false, engines: [] });
    host(k);
    k.on('GET', '/api/engines/local', { json: { url: 'https://127.0.0.1:7462', pin: 'P9', status: 'ok', known: E9 } });
    k.on('GET', '/api/state', { json: { device: { id: 'd1', name: '', account: null, registered: false, storeEngine: null, protection: 'file', protectionWeak: true }, engines: [{ ...pc, signedIn: false }], pairing: null } });
    await k.be.start();
    expect(k.be.snapshot().firstRun).toMatchObject({ thisPc: null });
    const b = world({ registered: false, engines: [] });
    host(b, false);
    b.on('GET', '/api/engines/local', { status: 204 });
    await b.be.start();
    expect(b.be.snapshot().firstRun).toMatchObject({ thisPc: null });
    const c = world({ registered: false, engines: [] });
    c.on('GET', '/api/engines/local', { status: 204 });
    await c.be.start();
    expect(c.be.snapshot().firstRun?.thisPc).toBeNull();
    // A this-pc request from such a device sends nothing.
    c.be.firstRunStart({ how: 'setup', where: 'this-pc', address: '', deviceName: 'laptop' });
    await c.settle();
    expect(posts(c.calls)).toEqual([]);
    expect(c.be.snapshot().firstRun?.problem).toBe('This device cannot run an engine');
  });

  it('shows the upgrade\'s restart in its engine step, with Restart now and later', async () => {
    const w = world();
    const steps = (engine: string, message: string | null = null) => ({ json: {
      legacy: true, stage: 'new', steps: [{ id: 'engine', state: engine, message }, ...(['recovery', 'close', 'convert'] as const).map(id => ({ id, state: 'todo', message: null }))],
      found: { installFolder: 'C:\\old', otherInstallFolders: [], localVms: ['atlas'], remoteVms: [], hosts: [], profiles: [], unmergedChanges: 0, vault: false, backupKeys: 0, upstream: false, channel: 'stable' },
      storeEngine: null, localEngine: null, items: [], notes: [], oldWriters: [], running: false, error: null, oldHosts: [] } });
    w.on('GET', '/api/upgrade', steps('todo'));
    w.on('POST', '/api/upgrade/engine', () => {
      w.on('GET', '/api/upgrade', steps('restart', 'Windows must restart to turn on Hyper-V.'));
      return { status: 202, json: {} };
    });
    w.on('POST', '/api/device/restart', { status: 202 });
    await w.be.start();
    expect(w.be.snapshot().upgrade).toMatchObject({ step: 'engine', restart: null });
    w.be.upgradeNext();
    await w.settle();
    expect(w.be.snapshot().upgrade).toMatchObject({ step: 'engine', error: null, restart: 'Windows must restart to turn on Hyper-V.' });
    w.be.restartForEngine(false);
    expect(w.be.snapshot().upgrade?.restart).toBeNull();
    w.be.upgradeNext();
    await w.settle();
    expect(w.be.snapshot().upgrade?.restart).toBe('Windows must restart to turn on Hyper-V.');
    w.be.restartForEngine(true);
    await w.settle();
    expect(posts(w.calls).map(c => c.path)).toEqual(['/api/upgrade/engine', '/api/upgrade/engine', '/api/device/restart']);
  });
});

describe('ApiBackend agent sign-in', () => {
  const P = `/api/engines/${E1}/api/v1`;
  const session = (o: Record<string, unknown> = {}) => ({
    id: 'si1', agent: 'claude-code', state: 'running', outcome: null, text: '', revision: 1, signedIn: null, started: '2026-11-20T10:00:00Z', ended: null, ...o,
  });

  it('starts the sign-in, follows its terminal, types into it, and reads the agents again when it signed in', async () => {
    const { be, calls, on, settle } = world();
    await be.start();
    on('POST', `${P}/vms/atlas/agents/claude-code/sign-in`, { status: 202, json: session() });
    be.signIn('atlas', 'claude-code');
    expect(be.snapshot().signIn).toEqual({ vmId: 'atlas', agent: 'claude-code', state: 'starting', text: '' });
    await settle();
    expect(be.snapshot().signIn).toMatchObject({ state: 'running', text: '' });

    // An older answer does not take back what was read.
    on('GET', `${P}/vms/atlas/agents/claude-code/sign-in`, { json: session({ text: 'old', revision: 0 }) });
    be.onEvent('agent-sign-in.output', { seq: 0, type: 'agent-sign-in.output', engine: E1, data: { id: 'si1', vm: 'atlas' } });
    await settle();
    expect(be.snapshot().signIn!.text).toBe('');
    on('GET', `${P}/vms/atlas/agents/claude-code/sign-in`, { json: session({ text: 'visit: https://x.example/o\nPaste code here > ', revision: 2 }) });
    // Another session's output, or another VM's, is not followed.
    be.onEvent('agent-sign-in.output', { seq: 1, type: 'agent-sign-in.output', engine: E1, data: { id: 'other', vm: 'atlas' } });
    be.onEvent('agent-sign-in.output', { seq: 2, type: 'agent-sign-in.output', engine: E1, data: { id: 'si1', vm: 'harbor' } });
    await settle();
    expect(calls.filter(c => c.method === 'GET' && c.path.endsWith('/sign-in')).length).toBe(1);
    be.onEvent('agent-sign-in.output', { seq: 3, type: 'agent-sign-in.output', engine: E1, data: { id: 'si1', vm: 'atlas' } });
    await settle();
    expect(be.snapshot().signIn!.text).toContain('Paste code here');

    on('POST', `${P}/vms/atlas/agents/claude-code/sign-in/input`, { status: 204 });
    be.signInInput({ text: 'the-code' });
    be.signInInput({ key: 'down' });
    await settle();
    expect(posts(calls).filter(c => c.path.endsWith('/input')).map(c => c.body)).toEqual([{ text: 'the-code', session: 'si1' }, { key: 'down', session: 'si1' }]);

    on('GET', `${P}/vms/atlas/agents/claude-code/sign-in`, { json: session({ state: 'ended', outcome: 'done', signedIn: true, revision: 5 }) });
    on('GET', `${P}/vms/atlas/agents`, { json: { reportedAt: null, agents: [{ tool: 'claude', name: 'Claude Code', version: '2.1.0', latest: '2.2.0', updateAvailable: true, signedIn: true }] } });
    be.onEvent('agent-sign-in.ended', { seq: 4, type: 'agent-sign-in.ended', engine: E1, data: { id: 'si1', vm: 'atlas' } });
    await settle();
    expect(be.snapshot().signIn).toBeNull();
    expect(be.snapshot().vms.find(v => v.name === 'atlas')!.agents.find(a => a.id === 'claude')!.signedIn).toBe(true);
  });

  it('keeps the last text it showed when the engine forgot it at the end', async () => {
    const { be, on, settle } = world();
    await be.start();
    on('POST', `${P}/vms/atlas/agents/claude-code/sign-in`, { status: 202, json: session({ text: 'Paste code here > bad\nOAuth error', revision: 2 }) });
    be.signIn('atlas', 'claude-code');
    await settle();
    on('GET', `${P}/vms/atlas/agents/claude-code/sign-in`, { json: session({ state: 'ended', outcome: 'failed', signedIn: false, text: '', revision: 3 }) });
    on('GET', `${P}/vms/atlas/agents`, { json: { reportedAt: null, agents: [] } });
    be.onEvent('agent-sign-in.ended', { seq: 1, type: 'agent-sign-in.ended', engine: E1, data: { id: 'si1', vm: 'atlas' } });
    await settle();
    expect(be.snapshot().signIn).toMatchObject({ state: 'failed', text: 'Paste code here > bad\nOAuth error' });
  });

  it('shows a refused start in the panel, and cancels a running one on the engine', async () => {
    const { be, calls, on, settle } = world();
    await be.start();
    on('POST', `${P}/vms/atlas/agents/codex/sign-in`, { status: 409, json: { title: 'The VM has no SSH endpoint the engine can dial.', status: 409, code: 'vm-endpoint-unknown' } });
    be.signIn('atlas', 'codex');
    await settle();
    expect(be.snapshot().signIn).toMatchObject({ state: 'failed', text: 'The VM has no SSH endpoint the engine can dial.' });
    be.closeSignIn();
    expect(be.snapshot().signIn).toBeNull();
    expect(calls.filter(c => c.method === 'DELETE')).toEqual([]);

    on('POST', `${P}/vms/atlas/agents/codex/sign-in`, { status: 202, json: session({ agent: 'codex', text: 'code ABCD' }) });
    on('DELETE', `${P}/vms/atlas/agents/codex/sign-in`, { status: 204 });
    be.signIn('atlas', 'codex');
    await settle();
    be.closeSignIn();
    await settle();
    expect(calls.filter(c => c.method === 'DELETE').map(c => c.path + c.query)).toEqual([`${P}/vms/atlas/agents/codex/sign-in?session=si1`]);
    expect(be.snapshot().signIn).toBeNull();
  });

  it('ends a sign-in put away before the engine answered, by the id the answer named', async () => {
    const { be, calls, on, settle } = world();
    await be.start();
    on('POST', `${P}/vms/atlas/agents/codex/sign-in`, { status: 202, json: session({ id: 'si7', agent: 'codex' }) });
    on('DELETE', `${P}/vms/atlas/agents/codex/sign-in`, { status: 204 });
    be.signIn('atlas', 'codex');
    be.closeSignIn();
    await settle();
    expect(calls.filter(c => c.method === 'DELETE').map(c => c.path + c.query)).toEqual([`${P}/vms/atlas/agents/codex/sign-in?session=si7`]);
    expect(be.snapshot().signIn).toBeNull();
  });
});

describe('ApiBackend sign-in without a pasted code', () => {
  const P = `/api/engines/${E1}/api/v1`;
  const F = `/api/connections/${E1}/atlas/sign-in`;
  const session = (o: Record<string, unknown> = {}) => ({
    id: 'si1', agent: 'claude-code', state: 'running', outcome: null, text: 'Paste code here > ', revision: 1, signedIn: null, started: '', ended: null, ...o,
  });
  const link = (port: number) => ({ url: `https://sign-in.example/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A${port}%2Fcallback`, port });

  it('asks for a browser sign-in, has the device forward its redirect, and closes the forward at the end', async () => {
    const { be, calls, on, settle } = world();
    await be.start();
    on('POST', `${P}/vms/atlas/agents/claude-code/sign-in`, { status: 202, json: session({ browser: link(45678) }) });
    on('POST', F, { json: { port: 45678 } });
    on('DELETE', F, { status: 204 });
    be.signIn('atlas', 'claude-code');
    await settle();
    expect(posts(calls).find(c => c.path.endsWith('/claude-code/sign-in'))!.body).toEqual({ browser: true });
    expect(posts(calls).filter(c => c.path === F).map(c => c.body)).toEqual([{ agent: 'claude-code', session: 'si1' }]);
    expect(be.snapshot().signIn).toMatchObject({ state: 'running', browser: true, text: 'Paste code here > ' });

    // Read again: asked once only.
    on('GET', `${P}/vms/atlas/agents/claude-code/sign-in`, { json: session({ browser: link(45678), revision: 2 }) });
    be.onEvent('agent-sign-in.output', { seq: 1, type: 'agent-sign-in.output', engine: E1, data: { id: 'si1', vm: 'atlas' } });
    await settle();
    expect(posts(calls).filter(c => c.path === F).length).toBe(1);

    on('GET', `${P}/vms/atlas/agents/claude-code/sign-in`, { json: session({ state: 'ended', outcome: 'done', signedIn: true, text: '', revision: 3 }) });
    on('GET', `${P}/vms/atlas/agents`, { json: { reportedAt: null, agents: [] } });
    be.onEvent('agent-sign-in.ended', { seq: 2, type: 'agent-sign-in.ended', engine: E1, data: { id: 'si1', vm: 'atlas' } });
    await settle();
    expect(be.snapshot().signIn).toBeNull();
    expect(calls.filter(c => c.method === 'DELETE' && c.path === F).length).toBe(1);
  });

  it('keeps the CLI\'s text and the paste when the device cannot forward; Codex starts again with its device code', async () => {
    const { be, calls, on, settle } = world();
    await be.start();
    on('POST', `${P}/vms/atlas/agents/claude-code/sign-in`, { status: 202, json: session({ browser: link(45678) }) });
    on('POST', F, { status: 409, json: { title: 'Port 45678 is in use on this device.', status: 409, code: 'port-taken' } });
    be.signIn('atlas', 'claude-code');
    await settle();
    expect(be.snapshot().signIn).toMatchObject({ state: 'running', text: 'Paste code here > ' });
    expect(be.snapshot().signIn!.browser).toBeUndefined();
    expect(posts(calls).filter(c => c.path.endsWith('/claude-code/sign-in')).length).toBe(1);

    let starts = 0;
    on('POST', `${P}/vms/atlas/agents/codex/sign-in`, () => {
      starts++;
      return { status: 202, json: starts === 1 ? session({ id: 'si2', agent: 'codex', browser: link(1455) }) : session({ id: 'si3', agent: 'codex', text: 'code ABCD' }) };
    });
    be.signIn('atlas', 'codex');
    await settle();
    expect(posts(calls).filter(c => c.path.endsWith('/codex/sign-in')).map(c => c.body)).toEqual([{ browser: true }, { browser: false }]);
    expect(be.snapshot().signIn).toMatchObject({ agent: 'codex', state: 'running', text: 'code ABCD' });
  });
});

describe('ApiBackend lost sign-ins', () => {
  const P = `/api/engines/${E1}/api/v1`;
  it('shows the VM\'s lost sign-in, reads the agents again when one changes, and puts one away on the engine', async () => {
    const { be, calls, on, settle } = world();
    await be.start();
    const agents = (lostAt: string | null) => ({ json: { reportedAt: null, agents: [{ tool: 'claude', name: 'Claude Code', version: '2.1.0', latest: '2.1.0', updateAvailable: false, signedIn: false, lostAt }] } });
    on('GET', `${P}/vms/atlas/agents`, agents('2026-11-20T08:00:00Z'));
    be.onEvent('agent-notice.changed', { seq: 1, type: 'agent-notice.changed', engine: E1, data: { id: 'claude', vm: 'atlas' } });
    await settle();
    expect(be.snapshot().vms.find(v => v.name === 'atlas')!.agents.find(a => a.id === 'claude')!.lostAt).toBe('2026-11-20T08:00:00Z');

    on('DELETE', `${P}/vms/atlas/agents/claude-code/notice`, { status: 204 });
    on('GET', `${P}/vms/atlas/agents`, agents(null));
    be.dismissSignInNotice('atlas', 'claude-code');
    await settle();
    expect(calls.filter(c => c.method === 'DELETE').map(c => c.path)).toEqual([`${P}/vms/atlas/agents/claude-code/notice`]);
    expect(be.snapshot().vms.find(v => v.name === 'atlas')!.agents.find(a => a.id === 'claude')!.lostAt).toBeNull();
  });
});

describe('ApiBackend agent reports', () => {
  const P = `/api/engines/${E1}/api/v1`;
  it('reads the VM\'s agents again at once when the engine says its report changed', async () => {
    const { be, on, settle } = world();
    await be.start();
    on('GET', `${P}/vms/atlas/agents`, { json: { reportedAt: null, agents: [{ tool: 'claude', name: 'Claude Code', version: '2.1.0', latest: '2.1.0', updateAvailable: false, signedIn: false, lostAt: null }] } });
    be.onEvent('vm.agents.changed', { seq: 1, type: 'vm.agents.changed', engine: E1, data: { id: 'atlas', vm: 'atlas' } });
    await settle();
    expect(be.snapshot().vms.find(v => v.name === 'atlas')!.agents.find(a => a.id === 'claude')!.signedIn).toBe(false);
  });
});

describe('ApiBackend upstream config repos', () => {
  const view = (state: string, message: string | null, refreshedAt = '2026-11-21T14:05:00Z') => ({ json: {
    running: false, refreshedAt, links: [{ id: 'r1', url: 'https://git.example.test/team/configs.git', ref: 'main', commit: 'c'.repeat(40), error: null,
      files: [{ profile: 'webshop', path: 'projects/webshop.json', state, message }] }],
  } });

  it('shows no line where no repository is linked', async () => {
    const { be } = world();
    await be.start();
    expect(be.snapshot().upstream).toBeNull();
  });

  it('shows where the shared profiles come from and what needs a look, and checks again on demand', async () => {
    const { be, calls, on, settle } = world();
    on('GET', '/api/upstream', view('conflict', 'Changed here and upstream: sdks.node.'));
    await be.start();
    const u = be.snapshot().upstream!;
    expect(u.repos).toEqual([{
      id: 'r1', url: 'https://git.example.test/team/configs.git', ref: 'main', error: null,
      files: [{ profile: 'webshop', path: 'projects/webshop.json', state: 'conflict', message: 'Changed here and upstream: sdks.node.' }],
    }]);
    expect(u.problem).toBe('webshop: Changed here and upstream: sdks.node.');
    expect(u.when).toMatch(/^\d\d:\d\d$/);

    // Checked now: merged, and the profiles are read again.
    on('POST', '/api/upstream/refresh', view('merged', null, '2026-11-21T14:35:00Z'));
    const profileReads = calls.filter(c => c.path.endsWith('/api/v1/profiles')).length;
    be.refreshUpstream();
    await settle();
    expect(posts(calls).map(c => c.path)).toContain('/api/upstream/refresh');
    expect(be.snapshot().upstream!.problem).toBeNull();
    expect(calls.filter(c => c.path.endsWith('/api/v1/profiles')).length).toBeGreaterThan(profileReads);

    // A refresh on the agent's schedule announces itself: the line follows.
    on('GET', '/api/upstream', { json: { running: false, refreshedAt: '2026-11-21T15:05:00Z', links: [{ id: 'r1', url: 'https://git.example.test/team/configs.git', ref: 'main', commit: null,
      error: 'The repository could not be fetched.', files: [{ profile: 'webshop', path: 'projects/webshop.json', state: 'failed', message: 'The repository could not be fetched.' }] }] } });
    be.onEvent('upstream', { seq: 5, type: 'upstream', engine: null, data: null });
    await settle();
    expect(be.snapshot().upstream!.problem).toBe('https://git.example.test/team/configs.git: The repository could not be fetched.');
  });

  it('links a repo, lists and imports profiles, and removes the link', async () => {
    const { be, calls, on } = world();
    await be.start();

    on('POST', '/api/upstream/repos', { json: {
      id: 'r1', url: 'https://git.example.test/team/configs.git', ref: 'main', commit: 'a'.repeat(40),
      files: [{ path: 'projects/billing.json', name: 'billing', tracked: false, trackedAs: null, existsLocally: false, valid: true, error: null }],
    } });
    on('GET', '/api/upstream', { json: {
      running: false, refreshedAt: '2026-11-21T14:05:00Z',
      links: [{ id: 'r1', url: 'https://git.example.test/team/configs.git', ref: 'main', commit: 'a'.repeat(40), error: null, files: [] }],
    } });
    const added = await be.addUpstreamRepo('https://git.example.test/team/configs.git', 'main');
    expect(added.id).toBe('r1');
    expect(added.files).toHaveLength(1);
    expect(be.snapshot().upstream?.repos.map(r => r.id)).toEqual(['r1']);

    on('GET', '/api/upstream/repos/r1/files', { json: {
      id: 'r1', url: 'https://git.example.test/team/configs.git', ref: 'main', commit: 'a'.repeat(40),
      files: [{ path: 'projects/billing.json', name: 'billing', tracked: false, trackedAs: null, existsLocally: false, valid: true, error: null }],
    } });
    const listed = await be.listUpstreamFiles('r1');
    expect(listed.files[0].name).toBe('billing');

    on('POST', '/api/upstream/repos/r1/import', { json: {
      id: 'r1', url: 'https://git.example.test/team/configs.git', commit: 'a'.repeat(40),
      results: [{ profile: 'billing', path: 'projects/billing.json', state: 'merged', message: null }],
      view: {
        running: false, refreshedAt: '2026-11-21T14:06:00Z',
        links: [{ id: 'r1', url: 'https://git.example.test/team/configs.git', ref: 'main', commit: 'a'.repeat(40), error: null,
          files: [{ profile: 'billing', path: 'projects/billing.json', state: 'merged', message: null }] }],
      },
    } });
    const profileReads = calls.filter(c => c.path.endsWith('/api/v1/profiles')).length;
    const imported = await be.importUpstreamFiles('r1', [{ path: 'projects/billing.json' }]);
    expect(imported.results[0].state).toBe('merged');
    expect(be.snapshot().upstream?.repos[0].files).toHaveLength(1);
    expect(calls.filter(c => c.path.endsWith('/api/v1/profiles')).length).toBeGreaterThan(profileReads);

    on('DELETE', '/api/upstream/repos/r1', { status: 204 });
    on('GET', '/api/upstream', { json: { running: false, refreshedAt: '2026-11-21T14:07:00Z', links: [] } });
    await be.removeUpstreamRepo('r1');
    expect(be.snapshot().upstream).toBeNull();
  });
});

describe('ApiBackend OpenCode with an OpenRouter key', () => {
  const P = `/api/engines/${E1}/api/v1`;
  it('asks for the key first, starts OpenRouter\'s sign-in, sends the key once as a secret; its own list is the other way', async () => {
    const { be, calls, on, settle } = world();
    await be.start();
    be.signIn('atlas', 'opencode');
    expect(be.snapshot().signIn).toEqual({ vmId: 'atlas', agent: 'opencode', state: 'key', text: '' });
    expect(calls.filter(c => c.path.includes('/sign-in'))).toEqual([]);

    const session = (o: Record<string, unknown> = {}) => ({ id: 'oc1', agent: 'opencode', state: 'running', outcome: null, text: '', revision: 1, signedIn: null, started: '', ended: null, ...o });
    on('POST', `${P}/vms/atlas/agents/opencode/sign-in`, { status: 202, json: session() });
    on('POST', `${P}/vms/atlas/agents/opencode/sign-in/input`, { status: 204 });
    be.signInWithKey('atlas', 'sk-or-v1-test');
    await settle();
    expect(posts(calls).filter(c => c.path.endsWith('/opencode/sign-in')).map(c => c.body)).toEqual([{ browser: true, provider: 'openrouter' }]);
    expect(posts(calls).filter(c => c.path.endsWith('/input')).map(c => c.body)).toEqual([{ secret: 'sk-or-v1-test', session: 'oc1' }]);
    expect(JSON.stringify(be.snapshot())).not.toContain('sk-or-v1-test');

    be.signIn('atlas', 'opencode', 'list');
    await settle();
    expect(posts(calls).filter(c => c.path.endsWith('/opencode/sign-in')).map(c => c.body).at(-1)).toEqual({ browser: true });
  });
});

describe('ApiBackend agent sign-in output before the start\'s answer', () => {
  it('follows output that comes before the engine named the session', async () => {
    const P = `/api/engines/${E1}/api/v1`;
    const { be, on, settle } = world();
    await be.start();
    on('POST', `${P}/vms/atlas/agents/codex/sign-in`, () => ({ status: 202, json: { id: 'si2', agent: 'codex', state: 'running', outcome: null, text: '', revision: 0, signedIn: null, started: '', ended: null } }));
    on('GET', `${P}/vms/atlas/agents/codex/sign-in`, { json: { id: 'si2', agent: 'codex', state: 'running', outcome: null, text: 'code ABCD', revision: 3, signedIn: null, started: '', ended: null } });
    be.signIn('atlas', 'codex');
    be.onEvent('agent-sign-in.output', { seq: 1, type: 'agent-sign-in.output', engine: E1, data: { id: 'si2', vm: 'atlas' } });
    await settle();
    // The start's own answer (revision 0) came after the read (revision 3): the text stays.
    expect(be.snapshot().signIn).toMatchObject({ state: 'running', text: 'code ABCD' });
  });
});

describe('ApiBackend initial loading and progressive VM delivery', () => {
  const P = `/api/engines/${E1}/api/v1`;

  it('stays loading until the VM list arrives, then publishes VMs before slow per-VM and admin calls finish', async () => {
    const { be, on, settle } = world();
    expect(be.snapshot().loading).toBe(true);

    let releaseVms!: () => void;
    let releaseAdmin!: () => void;
    const vmsGate = new Promise<void>(r => { releaseVms = r; });
    const adminGate = new Promise<void>(r => { releaseAdmin = r; });

    on('GET', `${P}/vms`, async () => {
      await vmsGate;
      return { json: [vmResponse('atlas', 'alex')] };
    });
    on('GET', `${P}/host/status`, async () => {
      await adminGate;
      return { json: { health: { hypervisor: 'ok', database: 'ok', media: 'ok', inventory: 'ok' }, capacity: { ram: { totalBytes: 64 * 1024 ** 3, committedBytes: 16 * 1024 ** 3 }, cpu: { logical: 16, active: 8 }, volumes: [] }, capacityMode: 'observe' } };
    });

    const start = be.start();
    await settle();
    // Before /api/v1/vms answers: still loading, so the UI must not flash "New VM".
    expect(be.snapshot().loading).toBe(true);
    expect(be.snapshot().vms).toEqual([]);

    // Once /api/v1/vms answers, the VM appears immediately even though slow admin endpoints are still in flight.
    releaseVms();
    await settle();
    expect(be.snapshot().loading).toBe(false);
    expect(be.snapshot().vms.map(v => v.name)).toEqual(['atlas']);

    releaseAdmin();
    await start;
    expect(be.snapshot().loading).toBe(false);
    expect(be.snapshot().hosts[0].capacity.ram).toEqual([16, 64]);
  });

  it('clears loading once an engine genuinely returns zero VMs', async () => {
    const { be, on } = world();
    on('GET', `${P}/vms`, { json: [] });
    await be.start();
    expect(be.snapshot().loading).toBe(false);
    expect(be.snapshot().vms).toEqual([]);
  });

  it('retries failed initial load or failed engine read when the surface is shown again', async () => {
    const { be, on, settle } = world();
    let failState = true;
    on('GET', '/api/state', () => failState
      ? { status: 503, json: { title: 'starting', status: 503 } }
      : { json: { device: { id: 'd1', name: 'laptop', account: 'acct1', registered: true, storeEngine: E1, protection: 'file', protectionWeak: true, recoveryUnconfirmed: false }, engines: [{ id: E1, name: 'orchard', url: 'https://orchard.test:8443', pin: 'AB', engineId: 'x', enrolled: true, signedIn: false, store: true }], pairing: null } });

    await be.start();
    expect(be.snapshot().loading).toBe(false);
    expect(be.snapshot().vms).toEqual([]);

    failState = false;
    be.refreshOnShow();
    await settle();
    expect(be.snapshot().vms.map(v => v.name)).toEqual(['atlas']);
  });
});

describe('ApiBackend VM storage path and relocation', () => {
  const P = `/api/engines/${E1}/api/v1`;

  it('reads storageMove capability, host default path, and VM diskPath, and saves with optional batch move', async () => {
    const { be, on, calls, settle } = world();
    on('GET', `${P}/host/capabilities`, { json: { kind: 'hyperv', backend: 'hyperv', capabilities: {}, nested: { available: true, default: true, selectable: true }, policy: { storageMove: true } } });
    on('GET', `${P}/vms`, { json: [{ ...vmResponse('atlas', 'alex'), diskPath: 'C:\\ProgramData\\Microsoft\\Windows\\Virtual Hard Disks\\atlas.vhdx' }] });
    on('GET', `${P}/host/config`, { json: { repair: { auto: true, chat: false, source: 'default', updatedAt: null }, storage: { vmStorageRoot: 'D:\\VMs', source: 'stored', updatedAt: '2026-11-25T10:00:00Z' } } });
    on('PUT', `${P}/host/config`, { json: { storage: { vmStorageRoot: 'E:\\FastVMs', source: 'stored', updatedAt: '2026-11-25T12:00:00Z' } } });
    on('POST', `${P}/host/vms/storage/move`, { status: 202, json: { vms: ['atlas'], destinationPath: 'E:\\FastVMs' } });
    const moveJob = { id: 'j-move-1', kind: 'move-storage', vmName: 'atlas', state: 'running', phase: 'move', created: '2026-11-25T12:00:00Z', progress: [] };
    let moved = false;
    on('GET', `${P}/jobs`, () => ({ json: moved ? [moveJob] : [] }));
    on('POST', `${P}/vms/atlas/storage/move`, () => { moved = true; return { status: 202, json: { jobId: 'j-move-1' } }; });
    on('GET', `${P}/jobs/j-move-1`, { json: moveJob });

    await be.start();
    expect(be.snapshot().hosts[0].storageMoveSupported).toBe(true);
    expect(be.snapshot().hosts[0].vmStorageRoot).toBe('D:\\VMs');
    expect(be.snapshot().vms[0].diskPath).toBe('C:\\ProgramData\\Microsoft\\Windows\\Virtual Hard Disks\\atlas.vhdx');

    // Save host path without moving VMs.
    be.setHostStoragePath(E1, 'E:\\FastVMs', false);
    await settle();
    expect(calls.some(c => c.method === 'PUT' && c.path === `${P}/host/config` && (c.body as { storage?: { vmStorageRoot?: string } })?.storage?.vmStorageRoot === 'E:\\FastVMs')).toBe(true);
    expect(calls.some(c => c.method === 'POST' && c.path === `${P}/host/vms/storage/move`)).toBe(false);

    // Save host path with auto-move all VMs.
    be.setHostStoragePath(E1, 'E:\\FastVMs', true);
    await settle();
    expect(calls.some(c => c.method === 'POST' && c.path === `${P}/host/vms/storage/move` && (c.body as { destinationPath?: string })?.destinationPath === 'E:\\FastVMs')).toBe(true);

    // Move an individual VM.
    be.moveVmStorage(E1, 'atlas', 'F:\\Single');
    await settle();
    expect(calls.some(c => c.method === 'POST' && c.path === `${P}/vms/atlas/storage/move` && (c.body as { destinationPath?: string })?.destinationPath === 'F:\\Single')).toBe(true);
    expect(be.snapshot().jobs.some(j => j.kind === 'move' && j.vmId === 'atlas')).toBe(true);
  });
});

describe('ApiBackend: UI parity, group 1', () => {
  const P = `/api/engines/${E1}/api/v1`;
  const desired = (settings: Record<string, unknown>) => ({ json: { desired: { projects: [], settings }, hash: 'h', updatedAt: null, updatedBy: null } });

  it('keeps T3 Code and its HTTPS web server apart: either turns off without changing the other', async () => {
    const { be, on, calls, settle } = world();
    on('GET', `${P}/vms/atlas/desired`, desired({ t3Code: 'false', t3CodeHttps: 'true' }));
    on('PUT', `${P}/vms/atlas/desired`, b => ({ json: { desired: b, hash: 'h2', updatedAt: null, updatedBy: null } }));
    await be.start();
    const svc = be.snapshot().vms.find(v => v.name === 'atlas')!.settings.services;
    expect([svc.t3Code, svc.t3Web]).toEqual([false, true]);
    be.saveSettings('atlas', { services: { t3Code: true } });
    await settle();
    expect(calls.filter(c => c.method === 'PUT').at(-1)!.body).toEqual({ projects: [], settings: { t3Code: 'true', t3CodeHttps: 'true' } });
    be.saveSettings('atlas', { services: { t3Web: false } });
    await settle();
    expect(calls.filter(c => c.method === 'PUT').at(-1)!.body).toEqual({ projects: [], settings: { t3Code: 'false', t3CodeHttps: 'false' } });
  });

  it('reads and saves the T3 Code channel, Construct build and auto-approval', async () => {
    const { be, on, calls, settle } = world();
    on('GET', `${P}/vms/atlas/desired`, desired({ t3Code: 'true', t3CodeChannel: 'nightly', t3CodePatched: 'true', t3CodeAutoApprove: 'false' }));
    on('PUT', `${P}/vms/atlas/desired`, b => ({ json: { desired: b, hash: 'h2', updatedAt: null, updatedBy: null } }));
    await be.start();
    const svc = be.snapshot().vms.find(v => v.name === 'atlas')!.settings.services;
    expect([svc.t3Channel, svc.t3Patched, svc.t3AutoApprove]).toEqual(['nightly', true, false]);
    be.saveSettings('atlas', { services: { t3Channel: 'stable', t3AutoApprove: true } });
    await settle();
    expect(calls.find(c => c.method === 'PUT')!.body).toEqual({ projects: [], settings: { t3Code: 'true', t3CodeChannel: 'stable', t3CodePatched: 'true', t3CodeAutoApprove: 'true' } });
    expect(be.snapshot().notice?.text).toBe('Saved, applies at the next reprovision');
  });

  it('saves the T3 proxy address normalized, says whether the running VM took it, and refuses an invalid one', async () => {
    const { be, on, calls, settle } = world();
    on('GET', `${P}/vms/atlas/desired`, desired({ t3CodeProxyUrl: 'https://old.example.net' }));
    let applied = true;
    on('PUT', `${P}/vms/atlas/desired`, b => ({ json: { desired: b, hash: 'h2', updatedAt: null, updatedBy: null, t3CodeProxyUrlApplied: applied } }));
    await be.start();
    expect(be.snapshot().vms.find(v => v.name === 'atlas')!.settings.services.t3ProxyUrl).toBe('https://old.example.net');
    be.saveSettings('atlas', { services: { t3ProxyUrl: ' https://t3.example.net:8443/ ' } });
    await settle();
    const put = calls.find(c => c.method === 'PUT')!;
    expect(put.body).toEqual({ projects: [], settings: { t3CodeProxyUrl: 'https://t3.example.net:8443' } });
    // The user submitted it: the engine writes it into the VM even when it is the stored one.
    expect(put.query).toBe('?applyT3CodeProxyUrl=true');
    expect(be.snapshot().notice?.text).toBe('Saved; new pairing links use it');
    applied = false;
    be.saveSettings('atlas', { services: { t3ProxyUrl: '' } });
    await settle();
    expect(calls.filter(c => c.method === 'PUT').at(-1)!.body).toEqual({ projects: [], settings: { t3CodeProxyUrl: '' } });
    expect(be.snapshot().notice?.text).toBe('Saved; atlas gets it at its next reprovision (the VM is off or did not answer)');
    applied = true;
    be.saveSettings('atlas', { services: { t3ProxyUrl: '' } });
    await settle();
    expect(be.snapshot().notice?.text).toBe('Removed; new pairing links use the VM\'s own address');
    const before = calls.length;
    be.saveSettings('atlas', { services: { t3ProxyUrl: 'https://t3.example.net/path' } });
    await settle();
    expect(calls.length).toBe(before);
    expect(be.snapshot().notice?.text).toBe(PROXY_URL_ERROR);
  });

  it('normalizes proxy addresses by the guest\'s rule', () => {
    expect(normalizeProxyUrl('https://[2001:db8::1]:9443/')).toBe('https://[2001:db8::1]:9443');
    expect(normalizeProxyUrl('http://192.0.2.10')).toBe('http://192.0.2.10');
    expect(normalizeProxyUrl('  ')).toBe('');
    for (const bad of ['ftp://x.example', 'https://u@x.example', 'https://x.example:0', 'https://x.example:65536', 'https://x.example?q', 'https://x.example#f']) expect(normalizeProxyUrl(bad)).toBeNull();
    // Only an empty value clears it; a lone slash is not an address.
    expect(normalizeProxyUrl('/')).toBeNull();
    expect(normalizeProxyUrl(' / ')).toBeNull();
    // A bracketed host is a real IPv6 address (the engine's and the guest's rule).
    for (const good of ['https://[::1]', 'https://[::ffff:192.0.2.1]:8443', 'https://[1:2:3:4:5:6:7:8]', 'https://[::]']) expect(normalizeProxyUrl(good)).toBe(good);
    for (const bad of ['https://[:::]', 'https://[1::2::3]', 'https://[12345::1]', 'https://[192.0.2.1]', 'https://[]', 'https://[1:2:3:4:5:6:7:8:9]', 'https://[::1.2.3.256]', 'https://[:1::2]', 'https://[1::2:]'])
      expect(normalizeProxyUrl(bad), bad).toBeNull();
    expect([isIpv6('2001:db8::7'), isIpv6('1:2:3:4:5:6:1.2.3.4'), isIpv6('1:2:3:4:5:6:7:1.2.3.4')]).toEqual([true, true, false]);
  });

  it('applies the proxy field even when it holds the stored address, and clears it', () => {
    expect(proxySubmission(null, 'https://t3.example.net')).toBe('https://t3.example.net');
    expect(proxySubmission(' https://t3.example.net/ ', 'https://t3.example.net')).toBe('https://t3.example.net');
    expect(proxySubmission('', 'https://t3.example.net')).toBe('');
    expect(proxySubmission(null, '')).toBe('');
    expect(proxySubmission('https://[:::]', '')).toBeNull();
  });

  it('deletes a profile at the revision it read', async () => {
    const { be, on, calls, settle } = world();
    on('GET', `${P}/profiles`, { json: [{ name: 'webshop', revision: 7 }] });
    on('GET', `${P}/profiles/webshop`, { json: { name: 'webshop', revision: 7, profile: { name: 'webshop' } } });
    on('DELETE', `${P}/profiles/webshop`, { json: { status: 'applied', revision: 8, file: null, conflictId: null, fields: null } });
    await be.start();
    be.deleteProfile('webshop');
    await settle();
    const del = calls.find(c => c.method === 'DELETE')!;
    expect([del.path, del.query]).toEqual([`${P}/profiles/webshop`, '?baseRevision=7']);
    expect(be.snapshot().notice?.text).toBe('Deleted webshop');
  });

  it('adds a host only with the confirmed fingerprint, and removes one from this device', async () => {
    const { be, on, calls, settle } = world();
    on('POST', '/api/engines/probe', { json: { url: 'https://lab.example.net:8443', pin: 'CAFE', known: null } });
    on('POST', '/api/engines', { json: { id: E2, name: 'lab', url: 'https://lab.example.net:8443', pin: 'CAFE', engineId: 'y', enrolled: true, signedIn: true, store: false } });
    on('DELETE', `/api/engines/${E1}`, { status: 204 });
    await be.start();
    await expect(be.addHost({ address: 'lab.example.net', pin: 'BEEF', signIn: 'token', token: 't' })).rejects.toThrow(/different certificate/);
    await be.addHost({ address: 'lab.example.net', pin: 'cafe', signIn: 'token', token: ' t0k ' });
    expect(calls.find(c => c.method === 'POST' && c.path === '/api/engines')!.body).toEqual({ address: 'https://lab.example.net:8443', pin: 'cafe', userToken: 't0k', windowsSignIn: false });
    be.removeHost(E1);
    await settle();
    expect(calls.some(c => c.method === 'DELETE' && c.path === `/api/engines/${E1}`)).toBe(true);
    expect(be.snapshot().notice?.text).toBe('Removed orchard');
  });

  it('deletes the user\'s own VM and a child VM on its engine', async () => {
    const { be, on, calls, settle } = world();
    on('DELETE', `${P}/vms/atlas`, { status: 202, json: { jobId: 'j1' } });
    on('DELETE', `${P}/vms/atlas-kid`, { status: 202, json: { jobId: 'j2' } });
    await be.start();
    be.deleteChild('atlas', 'atlas-kid');
    be.deleteVm('atlas');
    await settle();
    expect(calls.filter(c => c.method === 'DELETE').map(c => c.path)).toEqual([`${P}/vms/atlas-kid`, `${P}/vms/atlas`]);
  });

  it('reads a VM\'s token usage per window and leaves out a window that failed', async () => {
    const { be, on } = world();
    on('GET', `${P}/vms/atlas/usage`, (_b, url) => url.searchParams.get('window') === 'all'
      ? { status: 500, json: { title: 'boom', status: 500 } }
      : { json: { window: url.searchParams.get('window'), generatedAt: '', totals: { tokens: url.searchParams.get('window') === 'today' ? 1234.4 : 98765, costUsd: 1.5 }, byUser: [], byVm: [] } });
    await be.start();
    const u = await be.vmUsage('atlas');
    expect(u.windows).toEqual({ today: { tokens: '1,234', cost: '$1.50' }, month: { tokens: '98,765', cost: '$1.50' }, all: null });
    expect(Object.keys(u.raw)).toEqual(['today', 'month', 'all']);
  });

  it('opens the console of a VM and of a child VM through the agent', async () => {
    const { be, on, calls, settle } = world();
    on('POST', `/api/connections/${E1}/atlas/console`, { status: 204 });
    await be.start();
    be.openConsole('atlas');
    be.openConsole('atlas', 'atlas-kid');
    await settle();
    expect(calls.filter(c => c.path.endsWith('/console')).map(c => c.body)).toEqual([{ child: null }, { child: 'atlas-kid' }]);
    expect(be.snapshot().na).not.toContain('console');
    expect(be.snapshot().notice?.text).toBe('Console of atlas-kid opened in the browser');
  });

  it('routes a host VM\'s console through a VM of the user on that host', () => {
    const vm = (id: string, name: string, children: string[] = []) => ({ id, name, hostId: E1, power: 'on', children: children.map(c => ({ name: c, os: '', left: '', power: 'on' })) });
    const s = {
      vms: [vm('atlas', 'atlas', ['atlas-kid'])],
      hosts: [{ id: E1, vms: [{ name: 'kai-box', role: 'primary', shared: false }, { name: 'lab-shared', role: 'child', shared: true }] }],
    } as unknown as Parameters<typeof consoleRoute>[0];
    expect(consoleRoute(s, E1, 'atlas')).toEqual({ vmId: 'atlas' });
    expect(consoleRoute(s, E1, 'atlas-kid')).toEqual({ vmId: 'atlas', child: 'atlas-kid' });
    expect(consoleRoute(s, E1, 'lab-shared')).toEqual({ vmId: 'atlas', child: 'lab-shared' });
    expect(consoleRoute(s, E1, 'kai-box')).toBeNull();
  });

  it('rotates a VM token in one request that the engine admits with its reprovision', async () => {
    const { be, on, calls, settle } = world();
    let busy = false;
    on('POST', `${P}/vms/kai-box/token`, () => busy
      ? { status: 409, json: { title: 'Another operation runs on this VM.', status: 409, code: 'operation-in-progress' } }
      : { status: 202, json: { jobId: 'j1', kind: 'primary', replayed: false, issuedAt: '' } });
    await be.start();
    be.hostVmAction(E1, 'kai-box', 'rotate-token');
    await settle();
    const body = calls.find(c => c.path === `${P}/vms/kai-box/token`)!.body as { kind: null; reprovision: boolean; requestId: string };
    expect([body.kind, body.reprovision]).toEqual([null, true]);
    expect(body.requestId).toMatch(/^token-[0-9a-f-]{36}$/);
    // No separate provision: the token never travels through this device.
    expect(calls.some(c => c.path === `${P}/vms/kai-box/jobs`)).toBe(false);
    expect(be.snapshot().notice?.text).toBe('New token for kai-box; reprovisioning it');
    expect(be.snapshot().na).not.toContain('vm-token');

    busy = true;
    be.hostVmAction(E1, 'kai-box', 'rotate-token');
    await settle();
    expect(be.snapshot().notice?.text).toBe('Another operation runs on this VM.');
    expect(calls.some(c => c.path === `${P}/vms/kai-box/jobs`)).toBe(false);
  });

  it('reads and saves a VM\'s admin controls on their own routes', async () => {
    const { be, on, calls, settle } = world();
    on('GET', `${P}/vms/kai-box/overrides`, { json: { stored: null, effective: { maxPrimaries: 2, allowChildCreation: true, maxRetainedChildren: 3, cpuBudget: null, ramBudgetBytes: null, storageBudgetBytes: null, maxChildLifetimeSeconds: 259200, allowNeverLifetime: false, allowSharing: true, allowHostForwards: true, usage: {} } } });
    on('GET', `${P}/vms/kai-box/network`, { json: { mode: null, effectiveMode: 'default', address: null, pendingMode: null, pendingAddress: null, desiredAddress: '192.0.2.20/24', gateway: '192.0.2.1', dns: ['192.0.2.53'], pending: false, maySwitchMode: true, maySetAddress: true, appliesOn: 'restart' } });
    on('GET', `${P}/vms/kai-box/memory-floor`, { json: { minimumRamGb: null, hostMinimumRamBytes: null, effectiveMinimumRamMb: 2048, ramGb: 8, source: 'host', mayEdit: true } });
    on('GET', `${P}/vms/kai-box/nested`, { status: 404, json: { title: 'not here', status: 404 } });
    on('GET', `${P}/vms/kai-box/idle-policy`, { json: { timeoutMinutes: 30, action: 'save', maxTimeoutMinutes: 120, clamped: false, forceEnabled: false } });
    for (const r of ['overrides', 'network', 'memory-floor', 'idle-policy']) on('PUT', `${P}/vms/kai-box/${r}`, { json: {} });
    await be.start();
    const a = await be.hostVmAdmin(E1, 'kai-box');
    expect(a.overrides!.effective.maxChildLifetimeHours).toBe(72);
    expect(a.network).toMatchObject({ address: '192.0.2.20/24', gateway: '192.0.2.1', dns: ['192.0.2.53'] });
    expect(a.nested).toBeNull();
    expect(a.problems).toEqual([]);
    await be.saveHostVmAdmin(E1, 'kai-box', { part: 'overrides', value: { allowChildCreation: false, maxRetainedChildren: 1, maxChildLifetimeHours: 12, maxChildLifetimeSeconds: null, allowNeverLifetime: null, allowSharing: null } });
    await be.saveHostVmAdmin(E1, 'kai-box', { part: 'network', value: { address: ' 192.0.2.30/24 ', gateway: '192.0.2.1', dns: ['192.0.2.53', ' '] } });
    await be.saveHostVmAdmin(E1, 'kai-box', { part: 'memoryFloor', value: 4 });
    await be.saveHostVmAdmin(E1, 'kai-box', { part: 'idle', value: { timeoutMinutes: 60, action: 'shutdown' } });
    await settle();
    const put = (r: string) => calls.find(c => c.method === 'PUT' && c.path === `${P}/vms/kai-box/${r}`)!.body;
    expect(put('overrides')).toEqual({ allowChildCreation: false, maxRetainedChildren: 1, maxChildLifetimeSeconds: 43200, allowNeverLifetime: null, allowSharing: null });
    expect(put('network')).toEqual({ address: '192.0.2.30/24', gateway: '192.0.2.1', dns: ['192.0.2.53'] });
    expect(put('memory-floor')).toEqual({ minimumRamGb: 4 });
    expect(put('idle-policy')).toEqual({ timeoutMinutes: 60, action: 'shutdown' });
  });

  it('re-inventories, prepares Windows media, keeps a MAK budget and notes, and installs a PFX', async () => {
    const { be, on, calls, settle } = world();
    on('GET', `${P}/host/capacity`, { json: {} });
    on('POST', `${P}/media/m1/prepare-windows`, { status: 202, json: { jobId: 'j' } });
    on('POST', `${P}/host/windows/keys`, { json: {} });
    on('PUT', `${P}/host/https/certificate`, { json: {} });
    await be.start();
    be.reinventory(E1);
    be.prepareWindows(E1, 'm1');
    be.addWinKey(E1, { product: 'Windows 11', edition: 'Pro', kind: 'MAK', key: 'AAAAA-BBBBB', budget: 5, notes: ' lab ' });
    be.installPfx(E1, 'TUlJ\nQkFB', 'secret');
    await settle();
    expect(calls.find(c => c.path === `${P}/host/capacity`)!.query).toBe('?refresh=true');
    expect(calls.some(c => c.method === 'POST' && c.path === `${P}/media/m1/prepare-windows`)).toBe(true);
    expect(calls.find(c => c.path === `${P}/host/windows/keys`)!.body).toEqual({ product: 'Windows 11', edition: 'Pro', kind: 'MAK', key: 'AAAAA-BBBBB', budget: 5, notes: 'lab' });
    expect(calls.find(c => c.path === `${P}/host/https/certificate`)!.body).toEqual({ certificatePem: null, privateKeyPem: null, pfx: 'TUlJQkFB', password: 'secret' });
  });

  it('keeps a stored override lifetime in seconds unless its hours are changed', () => {
    expect(lifetimeSeconds({ maxChildLifetimeHours: 1.4, maxChildLifetimeSeconds: 5000 })).toBe(5000);
    expect(lifetimeSeconds({ maxChildLifetimeHours: 1.5, maxChildLifetimeSeconds: 5400 })).toBe(5400);
    expect(lifetimeSeconds({ maxChildLifetimeHours: 2, maxChildLifetimeSeconds: 5000 })).toBe(7200);
    expect(lifetimeSeconds({ maxChildLifetimeHours: 12, maxChildLifetimeSeconds: null })).toBe(43200);
    expect(lifetimeSeconds({ maxChildLifetimeHours: null, maxChildLifetimeSeconds: 5000 })).toBeNull();
  });

  it('saves an unrelated override with the stored lifetime seconds as they are', async () => {
    const { be, on, calls, settle } = world();
    on('GET', `${P}/vms/kai-box/overrides`, { json: { stored: { vmName: 'kai-box', allowChildCreation: null, maxRetainedChildren: null, maxChildLifetimeSeconds: 5000, allowNeverLifetime: null, allowSharing: null, updatedAt: '' },
      effective: { maxPrimaries: 2, allowChildCreation: true, maxRetainedChildren: 3, cpuBudget: null, ramBudgetBytes: null, storageBudgetBytes: null, maxChildLifetimeSeconds: 5000, allowNeverLifetime: false, allowSharing: true, allowHostForwards: true, usage: {} } } });
    on('PUT', `${P}/vms/kai-box/overrides`, { json: {} });
    await be.start();
    const o = (await be.hostVmAdmin(E1, 'kai-box')).overrides!;
    expect([o.maxChildLifetimeHours, o.maxChildLifetimeSeconds]).toEqual([1.4, 5000]);
    const { effective: _e, ...value } = o;
    await be.saveHostVmAdmin(E1, 'kai-box', { part: 'overrides', value: { ...value, allowSharing: false } });
    await settle();
    expect(calls.find(c => c.method === 'PUT' && c.path === `${P}/vms/kai-box/overrides`)!.body).toMatchObject({ maxChildLifetimeSeconds: 5000, allowSharing: false });
  });

  it('fills the static IPv4 editor from the address the admin set only, and shows the one the VM has apart', () => {
    const net = (desiredAddress: string | null, address: string | null) => toHostVmAdmin(null, { mode: null, effectiveMode: 'default', address, pendingMode: null, pendingAddress: null, desiredAddress,
      gateway: null, dns: null, pending: false, maySwitchMode: true, maySetAddress: true, appliesOn: 'restart' }, null, null, null).network!;
    expect([net(null, '192.0.2.99').address, net(null, '192.0.2.99').applied]).toEqual(['', '192.0.2.99']);
    expect([net('192.0.2.20/24', '192.0.2.20').address, net('192.0.2.20/24', '192.0.2.20').applied]).toEqual(['192.0.2.20/24', '192.0.2.20']);
  });

  it('saves an export through the agent\'s save dialog, says nothing on a cancel and the reason on a failure', async () => {
    const { be, on, calls, settle } = world();
    on('GET', `${P}/vms/atlas/usage`, (_b, url) => ({ json: { window: url.searchParams.get('window'), generatedAt: '', totals: { tokens: 1, costUsd: 0 }, byUser: [], byVm: [] } }));
    let answer: { status?: number; json?: unknown } = { json: { saved: true, cancelled: false, path: 'C:\\Users\\me\\Downloads\\atlas-token-usage.json' } };
    on('POST', '/api/device/save-file', () => answer);
    await be.start();
    be.exportVmUsage('atlas');
    await settle();
    const body = calls.find(c => c.path === '/api/device/save-file')!.body as { fileName: string; content: string; filterLabel: string; extension: string };
    expect([body.fileName, body.filterLabel, body.extension]).toEqual(['atlas-token-usage.json', 'JSON file', 'json']);
    expect(JSON.parse(body.content)).toMatchObject({ vm: 'atlas', host: 'orchard' });
    expect(be.snapshot().notice?.text).toBe('Usage saved to C:\\Users\\me\\Downloads\\atlas-token-usage.json');

    answer = { json: { saved: false, cancelled: true, path: null } };
    const shown = be.snapshot().notice?.id;
    be.exportVmUsage('atlas');
    await settle();
    expect(be.snapshot().notice?.id).toBe(shown);

    answer = { status: 409, json: { title: 'The file could not be saved there: denied', status: 409, code: 'save-failed' } };
    be.exportVmUsage('atlas');
    await settle();
    expect(be.snapshot().notice?.text).toBe('The file could not be saved there: denied');
  });

  it('downloads an export in a plain browser tab whose agent has no save dialog, never in the desktop shell', async () => {
    const { be, on, settle } = world();
    on('GET', `${P}/vms/atlas/usage`, (_b, url) => ({ json: { window: url.searchParams.get('window'), generatedAt: '', totals: { tokens: 1, costUsd: 0 }, byUser: [], byVm: [] } }));
    on('POST', '/api/device/save-file', { status: 501, json: { title: 'Saving a file is not available on this device.', status: 501, code: 'not-available' } });
    const clicked: string[] = [];
    vi.stubGlobal('document', { createElement: () => ({ click() { clicked.push((this as unknown as { download: string }).download); }, remove() {} }), body: { appendChild() {} } });
    await be.start();
    be.exportVmUsage('atlas');
    await settle();
    expect(clicked).toEqual(['atlas-token-usage.json']);
    expect(be.snapshot().notice?.text).toBe('Usage download requested');

    vi.stubGlobal('chrome', { webview: { postMessage() {} } });
    be.exportVmUsage('atlas');
    await settle();
    expect(clicked).toHaveLength(1);
    expect(be.snapshot().notice?.text).toBe('Saving a file is not available on this device.');
    vi.unstubAllGlobals();
  });

  it('switches desktop notifications on the agent and opens the log', async () => {
    const { be, on, calls, settle } = world();
    let notifications = true;
    on('GET', '/api/device/settings', () => ({ json: { channel: 'stable', autoUpdate: false, startWithOs: false, notifications } }));
    on('PUT', '/api/device/settings', b => { notifications = (b as { notifications: boolean }).notifications; return { json: { channel: 'stable', autoUpdate: false, startWithOs: false, notifications } }; });
    on('POST', '/api/device/log', { status: 204 });
    await be.start();
    expect(be.snapshot().prefs.notifications).toBe(true);
    be.setPrefs({ notifications: false });
    be.openLog();
    await settle();
    expect(calls.find(c => c.method === 'PUT' && c.path === '/api/device/settings')!.body).toEqual({ notifications: false });
    expect(calls.some(c => c.method === 'POST' && c.path === '/api/device/log')).toBe(true);
    expect(be.snapshot().prefs.notifications).toBe(false);
    expect(be.snapshot().na).not.toContain('notifications');
    expect(be.snapshot().na).not.toContain('log');
    expect(be.snapshot().na).not.toContain('t3-proxy');
  });
});

describe('ApiBackend VM settings, reinstall and backup files', () => {
  const P = `/api/engines/${E1}/api/v1`;
  const disk = (desired: number, current = 60) => ({ current, desired, pending: desired !== current, minimumGb: 8, maximumGb: 500, appliesOn: 'next-reinstall' });
  const boot = (on: boolean, supported = true) => ({ checkpointsSupported: supported, automaticCheckpoints: on, startsWithHost: true, startWithHostFollows: 'idle-policy' });

  it('leaves only the parts the API cannot offer as not available', async () => {
    const { be } = world();
    await be.start();
    for (const f of ['sharing', 'vm-disk', 'vm-boot', 'vm-history', 'export-code'] as const) expect(be.snapshot().na).not.toContain(f);
    for (const f of ['vm-password', 'code-reveal', 'windows-sign-in'] as const) expect(be.snapshot().na).toContain(f);
  });

  it('reads the disk and boot settings once per VM, saves them on their own routes, and shows what the engine answered', async () => {
    const { be, calls, on, settle } = world();
    on('GET', `${P}/vms/atlas/disk`, { json: disk(60) });
    on('GET', `${P}/vms/atlas/boot`, { json: boot(false) });
    on('PUT', `${P}/vms/atlas/disk`, b => ({ json: disk((b as { diskGb: number }).diskGb) }));
    on('PUT', `${P}/vms/atlas/boot`, b => ({ json: boot((b as { automaticCheckpoints: boolean }).automaticCheckpoints) }));
    await be.start();
    let atlas = be.snapshot().vms.find(v => v.name === 'atlas')!;
    expect(atlas.diskSize).toEqual({ currentGb: 60, desiredGb: 60, minGb: 8, maxGb: 500, pending: false });
    expect(atlas.checkpointsSupported).toBe(true);
    expect(atlas.settings.hw).toMatchObject({ checkpoints: false, startWithHost: true });
    expect(atlas.settings.disk.ubuntu).toBe('24.04');
    await (be as unknown as { refreshAll(): Promise<void> }).refreshAll();
    expect(calls.filter(c => c.path === `${P}/vms/atlas/boot` && c.method === 'GET')).toHaveLength(1);

    be.saveSettings('atlas', { disk: { diskGb: 200 } });
    await settle();
    expect(calls.find(c => c.method === 'PUT' && c.path === `${P}/vms/atlas/disk`)!.body).toEqual({ diskGb: 200 });
    atlas = be.snapshot().vms.find(v => v.name === 'atlas')!;
    expect(atlas.diskSize).toMatchObject({ currentGb: 60, desiredGb: 200, pending: true });
    expect(atlas.settings.disk.diskGb).toBe(200);
    expect(be.snapshot().notice?.text).toBe('Saved; the next reinstall builds a 200 GB disk');

    be.saveSettings('atlas', { hw: { checkpoints: true } });
    await settle();
    expect(calls.find(c => c.method === 'PUT' && c.path === `${P}/vms/atlas/boot`)!.body).toEqual({ automaticCheckpoints: true });
    expect(be.snapshot().vms.find(v => v.name === 'atlas')!.settings.hw.checkpoints).toBe(true);
    // Neither went into the desired state nor restarted the VM.
    expect(posts(calls).some(c => c.path.endsWith('/desired') || c.path.endsWith('/lifecycle'))).toBe(false);
  });

  it('shows a host without checkpoints, and an engine without the routes, as it was', async () => {
    const { be, on } = world({ engines: [{ id: E1, name: 'orchard', url: 'https://orchard.test:8443' }, { id: E2, name: 'lab', url: 'https://lab.test:8443' }] });
    on('GET', `/api/engines/${E2}/api/v1/vms/harbor/boot`, { json: boot(false, false) });
    await be.start();
    const s = be.snapshot();
    expect(s.vms.find(v => v.name === 'harbor')!.checkpointsSupported).toBe(false);
    const atlas = s.vms.find(v => v.name === 'atlas')!;
    expect(atlas.checkpointsSupported).toBeUndefined();
    expect(atlas.diskSize).toBeUndefined();
    expect(atlas.settings.disk.diskGb).toBe(60);
  });

  it('keeps the chat history days in the desired state: all is 0, a number is days', async () => {
    const { be, on, settle } = world();
    const stored: { settings: Record<string, unknown> }[] = [];
    on('GET', `${P}/vms/atlas/desired`, { json: { desired: { projects: [], settings: { historyRetentionDays: 0 } }, hash: 'h', updatedAt: null, updatedBy: null } });
    on('PUT', `${P}/vms/atlas/desired`, b => { stored.push(b as never); return { json: { desired: b, hash: 'h2', updatedAt: null, updatedBy: null } }; });
    on('GET', `${P}/vms/harbor/desired`, { json: { desired: { projects: [], settings: { historyRetentionDays: 365 } }, hash: 'h', updatedAt: null, updatedBy: null } });
    await be.start();
    expect(be.snapshot().vms.find(v => v.name === 'atlas')!.settings.identity.historyDays).toBe('all');
    be.saveSettings('atlas', { identity: { historyDays: '90' } });
    await settle();
    be.saveSettings('atlas', { identity: { historyDays: 'all' } });
    await settle();
    expect(stored.map(d => d.settings.historyRetentionDays)).toEqual([90, 0]);
    expect(be.snapshot().notice?.text).toBe('Saved, applies at the next reprovision');
  });

  it('switches VS Code web in the running VM and says when it applies later', async () => {
    const { be, calls, on, settle } = world();
    let answer: { wanted: boolean; installed: boolean | null; active: boolean | null; applied: boolean; problem: string | null; port: number } =
      { wanted: false, installed: true, active: false, applied: true, problem: null, port: 8000 };
    // The engine keeps the switch in the VM's desired state, which the next read shows.
    on('PUT', `${P}/vms/atlas/vscode-web`, () => {
      on('GET', `${P}/vms/atlas/desired`, { json: { desired: { projects: [], settings: { vsCodeServeWeb: answer.wanted ? 'true' : 'false' } }, hash: 'h', updatedAt: null, updatedBy: null } });
      return { json: answer };
    });
    await be.start();
    expect(be.snapshot().vms.find(v => v.name === 'atlas')!.sharing.vscodeWeb).toBe(true);
    be.setSharing('atlas', 'vscodeWeb', false);
    await settle();
    expect(calls.find(c => c.method === 'PUT' && c.path === `${P}/vms/atlas/vscode-web`)!.body).toEqual({ on: false });
    let atlas = be.snapshot().vms.find(v => v.name === 'atlas')!;
    expect(atlas.sharing.vscodeWeb).toBe(false);
    expect(atlas.vscodeWebLive).toEqual({ applied: true, problem: null, port: 8000 });
    expect(be.snapshot().notice?.text).toBe('VS Code web stopped');

    answer = { wanted: true, installed: null, active: null, applied: false, problem: 'vm-not-running', port: 8000 };
    be.setSharing('atlas', 'vscodeWeb', true);
    await settle();
    atlas = be.snapshot().vms.find(v => v.name === 'atlas')!;
    expect(atlas.sharing.vscodeWeb).toBe(true);
    expect(atlas.vscodeWebLive).toEqual({ applied: false, problem: 'vm-not-running', port: 8000 });
    expect(be.snapshot().notice?.text).toBe('Saved; atlas starts VS Code web with it');
  });

  it('reads the live VS Code web state and port of a running VM on load', async () => {
    const { be, calls, on } = world();
    on('GET', `${P}/vms/atlas/vscode-web`, { json: { wanted: true, installed: true, active: false, applied: null, problem: null, port: 8443 } });
    await be.start();
    const atlas = be.snapshot().vms.find(v => v.name === 'atlas')!;
    expect(atlas.vscodeWebLive).toEqual({ applied: false, problem: 'apply-failed', port: 8443 });
    expect(calls.filter(c => c.method === 'GET' && c.path === `${P}/vms/atlas/vscode-web`)).toHaveLength(1);
  });

  it('reinstalls keeping a new backup by default, a stored backup, or nothing', async () => {
    const { be, calls, on, settle } = world();
    let n = 0;
    on('POST', `/api/engines/${E1}/vms/atlas/jobs`, () => ({ status: 202, json: { jobId: `r${++n}`, kind: 'reinstall', replayed: false } }));
    for (const id of ['r1', 'r2', 'r3']) on('GET', `${P}/jobs/${id}`, { json: job(id, 'atlas', 'succeeded', 'reinstall') });
    await be.start();
    be.reinstall('atlas', true);
    await settle();
    be.reinstall('atlas', false, { mode: 'existing', backupId: 'c'.repeat(32) });
    await settle();
    be.reinstall('atlas', false, { mode: 'wipe' });
    await settle();
    const bodies = posts(calls).filter(c => c.path === `/api/engines/${E1}/vms/atlas/jobs`).map(c => c.body as Record<string, unknown>);
    expect(bodies.map(b => [b.kind, b.freshImage, b.backupMode, b.backupId])).toEqual([
      ['reinstall', true, undefined, undefined], ['reinstall', false, 'existing', 'c'.repeat(32)], ['reinstall', false, 'wipe', undefined],
    ]);
    // The agent adds the backup's key; the page never holds it.
    expect(bodies.every(b => b.secrets === undefined)).toBe(true);
  });

  it('saves a stored backup to a file and restores one from a file through the agent\'s dialogs', async () => {
    const { be, calls, on, settle } = world();
    const id = 'c'.repeat(32);
    on('POST', `/api/engines/${E1}/vms/atlas/backups/${id}/save-file`, { json: { saved: true, cancelled: false, path: '/home/u/Downloads/atlas-backup.cbak', sizeBytes: 400e6 } });
    let restore: unknown = { started: true, cancelled: false, backupId: 'd'.repeat(32), jobId: 'rs1', imported: true, replayed: false };
    on('POST', `/api/engines/${E1}/vms/atlas/backups/restore-file`, () => ({ json: restore }));
    on('GET', `${P}/jobs/rs1`, { json: job('rs1', 'atlas', 'running', 'restore') });
    on('GET', `${P}/jobs`, { json: [job('rs1', 'atlas', 'running', 'restore')] });
    await be.start();
    be.saveBackupFile('atlas', id);
    await settle();
    expect(be.snapshot().notice?.text).toBe('Backup saved to /home/u/Downloads/atlas-backup.cbak');
    // Nothing of the backup passed through the page: the call has no body.
    expect(calls.find(c => c.path.endsWith('/save-file'))!.body).toBeUndefined();

    be.restoreBackupFile('atlas');
    await settle();
    expect((calls.find(c => c.path.endsWith('/restore-file'))!.body as { requestId: string }).requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(activeJob(be.snapshot(), 'atlas')).toMatchObject({ kind: 'restore', state: 'running' });

    // Cancelled in the dialog: nothing is followed.
    restore = { started: false, cancelled: true, backupId: null, jobId: null, imported: false, replayed: false };
    const reads = calls.filter(c => c.path.startsWith(`${P}/jobs/`)).length;
    be.restoreBackupFile('atlas');
    await settle();
    expect(calls.filter(c => c.path.startsWith(`${P}/jobs/`)).length).toBe(reads);

    // A refusal shows the agent's reason.
    on('POST', `/api/engines/${E1}/vms/atlas/backups/restore-file`, { status: 409, json: { title: 'Neither this account\'s backup key nor an old backup key it holds opens that backup.', status: 409, code: 'backup-key-not-held' } });
    be.restoreBackupFile('atlas');
    await settle();
    expect(be.snapshot().notice?.text).toBe('Neither this account\'s backup key nor an old backup key it holds opens that backup.');
  });
});

describe('ApiBackend recovery code, microphone, upstream push and pending scrubs', () => {
  const P = `/api/engines/${E1}/api/v1`;
  const CODE = ['ABCD', 'EFGH', 'JKLM', 'NPQR'];

  it('saves the recovery code as a text file through the agent\'s save dialog', async () => {
    const { be, calls, on, settle } = world();
    on('POST', '/api/device/save-file', { json: { saved: true, cancelled: false, path: '/home/u/Downloads/construct-recovery-code.txt' } });
    await be.start();
    be.exportRecoveryCode('file', CODE, 'acct1');
    await settle();
    const body = calls.find(c => c.path === '/api/device/save-file')!.body as { fileName: string; content: string; filterLabel: string; extension: string };
    expect([body.fileName, body.filterLabel, body.extension]).toEqual(['construct-recovery-code.txt', 'Text file', 'txt']);
    expect(body.content).toContain('ABCD-EFGH-JKLM-NPQR');
    expect(body.content).toContain('Account: acct1');
    expect(be.snapshot().notice?.text).toBe('Saved to /home/u/Downloads/construct-recovery-code.txt');
  });

  it('downloads the recovery code in a plain browser tab without a save dialog, and prints it from a frame of its own', async () => {
    const { be, on, settle } = world();
    on('POST', '/api/device/save-file', { status: 501, json: { title: 'Saving a file is not available on this device.', status: 501, code: 'not-available' } });
    const clicked: string[] = [];
    let printed = '';
    const pre = { textContent: '', style: { cssText: '' } };
    const frame = {
      style: { cssText: '' }, setAttribute() {}, remove() {},
      contentWindow: {
        document: { title: '', createElement: () => pre, body: { appendChild() {} } },
        addEventListener() {}, focus() {}, print() { printed = pre.textContent; },
      },
    };
    vi.stubGlobal('document', {
      createElement: (tag: string) => tag === 'iframe' ? frame : ({ click() { clicked.push((this as unknown as { download: string }).download); }, remove() {} }),
      body: { appendChild() {} },
    });
    await be.start();
    be.exportRecoveryCode('file', CODE);
    await settle();
    expect(clicked).toEqual(['construct-recovery-code.txt']);
    be.exportRecoveryCode('print', CODE, 'acct1');
    expect(printed).toContain('ABCD-EFGH-JKLM-NPQR');
    expect(frame.contentWindow.document.title).toBe('Construct recovery code');
    vi.unstubAllGlobals();
  });

  it('lists the microphones and keeps the chosen one on the agent, empty for the system default', async () => {
    const { be, calls, on, settle } = world();
    let micDevice: string | null = 'mic-2';
    on('GET', '/api/device/settings', () => ({ json: { channel: 'stable', autoUpdate: false, startWithOs: false, notifications: true, micDevice } }));
    on('PUT', '/api/device/settings', b => { const v = (b as { micDevice: string }).micDevice; micDevice = v || null; return { json: { channel: 'stable', autoUpdate: false, startWithOs: false, notifications: true, micDevice } }; });
    on('GET', '/api/device/microphones', { json: { devices: [{ id: 'mic-1', name: 'Built-in', isDefault: true }, { id: 'mic-2', name: 'Headset', isDefault: false }], selected: 'mic-2' } });
    await be.start();
    expect(be.snapshot().prefs.micDevice).toBe('mic-2');
    expect(await be.microphones()).toEqual([{ id: 'mic-1', name: 'Built-in', isDefault: true }, { id: 'mic-2', name: 'Headset', isDefault: false }]);
    be.setPrefs({ micDevice: null });
    await settle();
    expect(calls.filter(c => c.method === 'PUT' && c.path === '/api/device/settings').map(c => c.body)).toEqual([{ micDevice: '' }]);
    expect(be.snapshot().prefs.micDevice).toBeNull();
  });

  it('pushes a linked repository\'s profiles and reports each, and a refused push as the agent said', async () => {
    const { be, calls, on } = world();
    const view = { running: false, refreshedAt: '2026-11-21T14:05:00Z', links: [{ id: 'r1', url: 'https://git.example.test/team/configs.git', ref: 'main', commit: 'e'.repeat(40), error: null,
      files: [{ profile: 'webshop', path: 'projects/webshop.json', state: 'up-to-date', message: null }] }] };
    on('POST', '/api/upstream/repos/r1/push', { json: { id: 'r1', url: 'https://git.example.test/team/configs.git', branch: 'main', commit: 'e'.repeat(40),
      results: [{ profile: 'webshop', path: 'projects/webshop.json', state: 'pushed', message: null }, { profile: 'api', path: 'projects/api.json', state: 'conflict', message: 'Resolve the open conflict on this profile first.' }], view } });
    await be.start();
    const r = await be.pushUpstream('r1', undefined, ' share it ');
    expect(calls.find(c => c.path === '/api/upstream/repos/r1/push')!.body).toEqual({ message: 'share it' });
    expect(r).toEqual({ branch: 'main', commit: 'e'.repeat(40), results: [
      { profile: 'webshop', path: 'projects/webshop.json', state: 'pushed', message: null },
      { profile: 'api', path: 'projects/api.json', state: 'conflict', message: 'Resolve the open conflict on this profile first.' },
    ] });
    expect(be.snapshot().notice?.text).toBe('Pushed 1 profile to main');
    expect(be.snapshot().upstream!.repos[0].files[0].state).toBe('up-to-date');

    on('POST', '/api/upstream/repos/r1/push', { status: 409, json: { title: 'The branch moved on upstream since it was read; refresh and push again.', status: 409, code: 'push-rejected' } });
    await expect(be.pushUpstream('r1', ['webshop'])).rejects.toThrow('The branch moved on upstream since it was read; refresh and push again.');
    expect(calls.filter(c => c.path === '/api/upstream/repos/r1/push').at(-1)!.body).toEqual({ profiles: ['webshop'] });
  });

  it('lists the scrubs a VM still owes by name only and forgets them on request', async () => {
    const { be, calls, on, settle } = world();
    let vms = [{ vm: 'atlas', count: 2, names: ['deploy-key', 'forge-token'], since: Date.parse('2026-11-20T10:00:00Z'), delivered: true }];
    on('GET', `${P}/vault/scrubs`, () => ({ json: { vms } }));
    on('DELETE', `${P}/vault/scrubs/atlas`, () => { vms = []; return { status: 204 }; });
    await be.start();
    await settle();
    expect(be.snapshot().scrubs).toEqual([{ hostId: E1, vm: 'atlas', count: 2, names: ['deploy-key', 'forge-token'], since: expect.any(String), delivered: true }]);
    be.forgetScrubs(E1, 'atlas');
    await settle();
    expect(calls.some(c => c.method === 'DELETE' && c.path === `${P}/vault/scrubs/atlas`)).toBe(true);
    expect(be.snapshot().scrubs).toEqual([]);
  });

  it('formats insufficient-host-memory and generic start-failed problems in plain words', () => {
    const gib = 1024 ** 3;
    expect(problemText({ code: 'insufficient-host-memory', detail: 'Not enough free memory on the host to start the VM (10 GB needed, 6.3 GB free).' }))
      .toBe('Not enough free memory on the host to start the VM (10 GB needed, 6.3 GB free).');
    expect(problemText({ code: 'insufficient-host-memory', detail: 'VM operation refused: insufficient host memory.', neededBytes: 10 * gib, freeBytes: 6 * gib }))
      .toBe('Not enough free memory on the host to start the VM (10 GB needed, 6 GB free).');
    expect(problemText({ code: 'capacity-exhausted', resource: 'ram', requested: 10 * gib, available: 2 * gib, detail: 'VM operation refused: capacity exhausted.' }))
      .toBe('Not enough free memory on the host (10 GB needed, 2 GB available).');
    expect(problemText({ code: 'start-failed', detail: 'VM operation refused: start failed.' }))
      .toBe('The VM could not be started on the host.');
  });

  it('explains sign-in is required on 401 for an unauthenticated engine', async () => {
    const { be, on } = world();
    on('GET', '/api/state', {
      json: {
        device: { id: 'd1', name: 'laptop', account: 'acct1', registered: true, storeEngine: E1, protection: 'file', protectionWeak: true, recoveryUnconfirmed: false },
        engines: [{ id: E1, name: 'orchard', url: 'https://orchard.test:8443', pin: 'AB', engineId: null, enrolled: false, signedIn: false, store: false }],
        pairing: null,
      },
    });
    on('GET', `${P}/whoami`, { status: 401, json: {} });
    await be.start();
    expect(be.snapshot().hosts[0].problem).toBe('Sign in required — open Hosts to sign in');
  });

  it('marks a saved VM as saved and explains RAM changes apply once powered off', async () => {
    const { be, on, settle } = world();
    on('GET', `${P}/vms`, { json: [vmResponse('atlas', 'alex', { state: 'saved', ramGb: 10 })] });
    on('PUT', `${P}/vms/atlas/memory`, { json: { currentRamGb: 10, desiredRamGb: 8, pending: true, maximumRamGb: 2, recommendedRamGb: 2, warnings: [], appliesOn: 'next-stop-start' } });
    await be.start();
    const vm = be.snapshot().vms.find(v => v.name === 'atlas')!;
    expect(vm.saved).toBe(true);
    expect(be.snapshot().hosts[0].vms.find(v => v.name === 'atlas')!.saved).toBe(true);

    be.saveHostVm(E1, 'atlas', { memMaxGb: 8 });
    await settle();
    expect(be.snapshot().notice?.text).toContain('saved state is discarded');

    be.saveSettings('atlas', { hw: { memGb: 8 } }, 'later');
    await settle();
    expect(be.snapshot().notice?.text).toContain('saved state is discarded');
  });

  it('refreshes boot start-with-host after saving idle policy, avoids 0-minute saves, and reports clamping', async () => {
    const { be, on, calls, settle } = world();
    let startsWithHost = false;
    on('GET', `${P}/vms`, { json: [vmResponse('atlas', 'alex', { idlePolicy: { timeoutMinutes: 0, action: 'off', maxTimeoutMinutes: 0, clamped: false, forceEnabled: false } })] });
    on('GET', `${P}/vms/atlas/boot`, () => ({ json: { checkpointsSupported: true, automaticCheckpoints: false, startsWithHost, startWithHostFollows: 'idle-policy' } }));
    on('PUT', `${P}/vms/atlas/idle-policy`, body => {
      const b = body as { timeoutMinutes: number; action: string };
      startsWithHost = b.action === 'off';
      return { json: { timeoutMinutes: b.timeoutMinutes, action: b.action, maxTimeoutMinutes: 0, clamped: false, forceEnabled: false } };
    });
    await be.start();
    expect(be.snapshot().vms.find(v => v.name === 'atlas')!.settings.hw.startWithHost).toBe(false);

    // Switching from Never (timeout 0) to Save supplies a positive timeout instead of 0.
    be.saveSettings('atlas', { idle: { then: 'save' } });
    await settle();
    const putSave = calls.filter(c => c.method === 'PUT' && c.path === `${P}/vms/atlas/idle-policy`).at(-1)!;
    expect(putSave.body).toEqual({ timeoutMinutes: 60, action: 'save' });
    expect(be.snapshot().notice?.text).toBe('Saved');

    // Switching to Never sends timeout 0 + off and refreshes /boot so startWithHost turns true immediately.
    be.saveSettings('atlas', { idle: { then: 'never' } });
    await settle();
    const putNever = calls.filter(c => c.method === 'PUT' && c.path === `${P}/vms/atlas/idle-policy`).at(-1)!;
    expect(putNever.body).toEqual({ timeoutMinutes: 0, action: 'off' });
    expect(be.snapshot().vms.find(v => v.name === 'atlas')!.settings.hw.startWithHost).toBe(true);

    // Clamped responses tell the user rather than silently saying Saved.
    on('PUT', `${P}/vms/atlas/idle-policy`, { json: { timeoutMinutes: 60, action: 'save', maxTimeoutMinutes: 60, clamped: true, forceEnabled: true } });
    be.saveSettings('atlas', { idle: { afterMin: 120, then: 'save' } });
    await settle();
    expect(be.snapshot().notice?.text).toContain('60 min');
    expect(be.snapshot().notice?.text).toContain('limited by idle policy');
  });

  it('sends maxIdleTimeoutMinutes when saving a user allowance', async () => {
    const { be, on, calls, settle } = world();
    on('GET', `${P}/users`, {
      json: [{
        name: 'alex', role: 'admin', enabled: true, maxVms: 4, allowHostForwards: true, created: '2026-01-01T00:00:00Z',
        allowance: { allowChildCreation: true, maxRetainedChildren: 2, cpuBudget: null, ramBudgetBytes: null, storageBudgetBytes: null, maxChildLifetimeSeconds: null, allowNeverLifetime: true, allowSharing: true, maxIdleTimeoutMinutes: 60 },
        effective: { maxPrimaries: 4, allowChildCreation: true, maxRetainedChildren: 2, cpuBudget: null, ramBudgetBytes: null, storageBudgetBytes: null, maxChildLifetimeSeconds: null, allowNeverLifetime: true, allowSharing: true, allowHostForwards: true, maxIdleTimeoutMinutes: 60, usage: { primaries: 1, children: 0, cpus: 4, ramBytes: 0, storageBytes: 0 } },
        vms: { primaries: 1, children: 0 }, tokens: 0, allowNested: null, usageTokensMonth: 0, allowHttpsForwards: true,
      }],
    });
    on('GET', `${P}/users/alex/tokens`, { json: [] });
    on('PUT', `${P}/users/alex`, { json: {} });
    on('PUT', `${P}/users/alex/allowance`, { json: {} });
    await be.start();
    const user = be.snapshot().hosts[0].users.find(u => u.name === 'alex')!;
    expect(user.allowance.maxIdleMin).toBe(60);
    expect(user.allowance.effectiveMaxIdleMin).toBe(60);
    be.saveUser(E1, { ...user, allowance: { ...user.allowance, maxIdleMin: -1 } });
    await settle();
    const putAllow = calls.filter(c => c.method === 'PUT' && c.path === `${P}/users/alex/allowance`).at(-1)!;
    expect((putAllow.body as Record<string, unknown>).maxIdleTimeoutMinutes).toBe(-1);
  });
});
