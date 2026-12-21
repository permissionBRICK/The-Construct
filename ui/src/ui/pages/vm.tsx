import { useEffect, useState } from 'preact/hooks';
import type { Agent, ChildVm, Profile, ProfileConflict, SettingsPatch, Upstream, UpstreamRepoFiles, Vm, VmSettings, VmUsage } from '../../backend/types';
import { activeJob, running, vmDot, vmWord, newer, vmUpdateTarget, warnedJob } from '../../model/vm';
import { AGENTS, groupApplies, hwChange, swapSize } from '../../model/settings';
import { profileError } from '../../model/profile';
import { aliasWritten, proxySubmission, PROXY_URL_ERROR, UPSTREAM_SAYS } from '../../backend/api/map';
import { Icon } from '../icons';
import { Btn, Confirm, Dot, Field, Head, KV, NotYet, Page, Row, Sec, Seg, Select, Switch, Table, Tabs, Tag, UpTag } from '../kit';
import { copy, na, useApp } from '../ctx';
import { ActionButtons, JobBlock, MoveDiskRow, MovedNotes, NEEDS_RUNNING, PowerBtn, ReinstallConfirm, SignInBlock, SignInCards, VaultCards, WarnedBlock } from '../blocks';
import { signInState } from '../../model/signin';
import { shortVersion } from '../../model/update';

/* Pages of one VM: overview, projects (list, one project, its file), connections, backups, settings. */

/** A newer version of a coding agent is out: the engine says so, else the versions are compared. */
const agentBehind = (a: Agent) => a.newer ?? newer(a.latest, a.version);

/** A chosen agent's sign-in: signed in as the VM reports it, Sign in when it reports it signed out or has not reported
    the agent yet (a new VM), unknown when it reports the agent but cannot tell (a guest without the sign-in helper,
    until its next reprovision; finding 11). */
export function SignInCell({ vm, agent }: { vm: Vm; agent: (typeof AGENTS)[number] }) {
  const { s, be } = useApp();
  const state = signInState(vm.agents, agent.tool);
  if (state === 'yes') return <span class="okc signed"><Icon n="check" />Signed in</span>;
  if (state === 'unknown') return <span class="d" title="This VM cannot report its sign-in until its next reprovision">Unknown</span>;
  const busy = s.signIn?.vmId === vm.id && s.signIn.agent === agent.id && s.signIn.state !== 'failed' && s.signIn.state !== 'stopped';
  return <Btn sm icon="key" disabled={busy} onClick={() => be.signIn(vm.id, agent.id)}>Sign in</Btn>;
}

/** The overview's coding agents: one click to update an agent that has an update, or to sign in one that is signed out;
    nothing when neither applies (finding 27). Updating one agent updates only that agent without a full reprovision. */
export function AgentActions({ vm, a, busy }: { vm: Vm; a: Agent; busy: boolean }) {
  const { s, be } = useApp();
  const id = AGENTS.find(x => x.tool === a.id);
  const out = id && vm.settings.agents[id.id] && signInState(vm.agents, a.id) === 'no';
  const signing = !!id && s.signIn?.vmId === vm.id && s.signIn.agent === id.id && s.signIn.state !== 'failed' && s.signIn.state !== 'stopped';
  return (
    <span class="acts one">
      {agentBehind(a) && <Btn sm kind="amber" icon="up" title={`Update to ${a.latest}`} disabled={busy} onClick={() => be.updateAgents(vm.id, a.id)}>Update</Btn>}
      {out && <Btn sm icon="key" disabled={signing} onClick={() => be.signIn(vm.id, id.id)}>Sign in</Btn>}
    </span>
  );
}

/** Compact power symbol button for a child VM, slightly smaller than the main VM's PowerBtn. */
function ChildPowerBtn({ vmId, c }: { vmId: string; c: ChildVm }) {
  const { be } = useApp();
  const on = c.power === 'on' || c.power === 'starting';
  const busy = c.power === 'starting' || c.power === 'stopping';
  const label = on ? `Shut down ${c.name}` : `Start ${c.name}`;
  return (
    <button type="button" class={`ic sm ${on ? 'lit' : ''}`} disabled={busy} title={label} aria-label={label} onClick={() => be.childPower(vmId, c.name, !on)}>
      <Icon n="power" />
    </button>
  );
}

export function useBack() {
  const { surf, go } = useApp();
  return surf === 'phone' ? () => go({ page: 'home' }) : undefined;
}

export function Overview({ vm }: { vm: Vm }) {
  const { s, be } = useApp();
  const [wipe, setWipe] = useState(false);
  const job = activeJob(s, vm.id);
  const warned = warnedJob(s, vm.id);
  const host = s.hosts.find(h => h.id === vm.hostId);
  const vmUp = vmUpdateTarget(s, vm);
  const busy = job?.state === 'running';
  // A lost sign-in's card shows its own sign-in panel; any other one started here shows under the agents.
  const panel = s.signIn?.vmId === vm.id && !vm.agents.some(a => a.lostAt && AGENTS.find(x => x.tool === a.id)?.id === s.signIn!.agent) ? s.signIn : null;
  const big = (n: number | null) => (n === null ? '–' : String(n));
  const use = [
    { k: 'CPU', big: big(vm.usage.cpuPct), u: '%', p: vm.usage.cpuPct ?? 0 },
    { k: 'Memory', big: big(vm.usage.memUsedGb), u: `of ${vm.memTotalGb} GB`, p: ((vm.usage.memUsedGb ?? 0) / vm.memTotalGb) * 100 },
    { k: 'Disk', big: big(vm.usage.diskUsedGb), u: `of ${vm.diskTotalGb} GB`, p: ((vm.usage.diskUsedGb ?? 0) / vm.diskTotalGb) * 100 },
  ];
  return (
    <Page>
      <VaultCards />
      <SignInCards />
      <MovedNotes />
      <div class="vp">
        <div class="vp1">
          <div class="vpn">
            <div class="ey"><Dot s={vmDot(vm, job)} />{vmWord(vm, job)} · {host?.name} {host?.kind}</div>
            <h1>{vm.name}</h1>
            <span class="d m">{vm.address}{vm.os && ` · ${vm.os.split(' ').slice(0, 2).join(' ')}`}</span>
          </div>
          <PowerBtn vm={vm} />
        </div>
        <div class="vp2">
          <Btn kind="pri" icon="open" onClick={() => be.open(vm.id, 't3')} disabled={na(s, 'open') || !running(vm)} title={running(vm) ? undefined : NEEDS_RUNNING}>T3 Code</Btn>
          <Btn icon="code" onClick={() => be.open(vm.id, 'vscode')} disabled={na(s, 'open') || !running(vm)} title={running(vm) ? undefined : NEEDS_RUNNING}>VS Code</Btn>
          <Btn icon="term" onClick={() => be.open(vm.id, 'ssh')} disabled={na(s, 'open') || !running(vm)} title={running(vm) ? undefined : NEEDS_RUNNING}>SSH</Btn>
          <Btn icon="open" onClick={() => be.openConsole(vm.id)} disabled={na(s, 'console') || !running(vm)} title={running(vm) ? 'The VM\'s screen in the browser' : NEEDS_RUNNING}>Console</Btn>
          <span class="grow" />
          <ActionButtons vm={vm} busy={busy} onReinstall={() => setWipe(true)} />
        </div>
      </div>
      {job ? <JobBlock job={job} vm={vm} /> : wipe ? <ReinstallConfirm vm={vm} onCancel={() => setWipe(false)} /> : warned && <WarnedBlock job={warned} vm={vm} />}
      <div class="strip">
        {use.map(u => (
          <div><span class="sk">{u.k}</span><b>{u.big}<small>{u.u}</small></b><div class="bar"><i style={{ width: `${Math.min(100, u.p)}%` }} /></div></div>
        ))}
        <div><span class="sk">Construct</span><b title={vm.version}>{shortVersion(vm.version)}</b>{vmUp && <UpTag v={shortVersion(vmUp, s.prefs.channel)} />}</div>
      </div>
      <div class="g2">
        <Sec title="Coding agents">
          {vm.problems?.agents && <div class="line badc">{vm.problems.agents}</div>}
          {na(s, 'agents') ? <NotYet /> : <Table cols={[{ h: 'Agent' }, { h: 'Version', cls: 'm' }, { h: '', cls: 'e' }]}
            rows={vm.agents.filter(a => a.installed).map(a => [a.name,
              // The yellow Update names the newer version in its tooltip; without one, the version shows it.
              <>{a.version}{agentBehind(a) && na(s, 'agent-update') && <> <Tag warn>→ {a.latest}</Tag></>}</>,
              na(s, 'agent-update') ? '' : <AgentActions vm={vm} a={a} busy={busy} />])} />}
          {panel && <SignInBlock si={panel} />}
        </Sec>
        <Sec title="Child VMs">
          {(() => {
            const hasOs = vm.children.some(c => c.os);
            const cols = hasOs
              ? [{ h: 'Name', cls: 't' }, { h: 'System', cls: 'x' }, { h: 'Left', cls: 'm' }, { h: '', cls: 'e' }]
              : [{ h: 'Name', cls: 't' }, { h: 'Left', cls: 'm' }, { h: '', cls: 'e' }];
            return (
              <Table cols={cols} rows={vm.children.map(c => {
                const name = <span title={c.name}><Dot s={c.power === 'on' ? 'on' : c.power === 'starting' || c.power === 'stopping' ? 'busy' : 'off'} />{c.name}{c.shared && <> <Tag>shared</Tag></>}</span>;
                const acts = (
                  <span class="acts one">
                    <ChildPowerBtn vmId={vm.id} c={c} />
                    <Btn sm onClick={() => be.openConsole(vm.id, c.name)} disabled={na(s, 'console') || !running(vm) || c.power !== 'on'}
                      title={!running(vm) ? `The console opens through ${vm.name}; start it first` : c.power !== 'on' ? `Start ${c.name} first` : undefined}>Console</Btn>
                    <Confirm key={`delete-${c.name}`} label="Delete" icon="trash" verb={`Delete ${c.name}`} onYes={() => be.deleteChild(vm.id, c.name)} />
                  </span>
                );
                return hasOs ? [name, c.os, c.left, acts] : [name, c.left, acts];
              })} />
            );
          })()}
        </Sec>
      </div>
      <TokenUsage vm={vm} />
    </Page>
  );
}

/** The VM's token usage today, this month and all time, as its engine counts it (read when the page opens). */
function TokenUsage({ vm }: { vm: Vm }) {
  const { be } = useApp();
  const [u, setU] = useState<VmUsage | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const load = () => {
    setBusy(true);
    void be.vmUsage(vm.id).then(r => { setU(r); setErr(''); setBusy(false); }, (e: unknown) => { setErr(e instanceof Error ? e.message : 'The usage could not be read'); setBusy(false); });
  };
  useEffect(load, [vm.id]);
  const cell = (k: keyof VmUsage['windows']) => { const w = u?.windows[k]; return w ? <><b class="m">{w.tokens}</b> <span class="d m">{w.cost}</span></> : <span class="d">–</span>; };
  return (
    <Sec title="Token usage" right={<span class="acts one">
      <Btn sm icon="repro" title="Read again" disabled={busy} onClick={load} />
      <Btn sm icon="save" disabled={!u} onClick={() => be.exportVmUsage(vm.id)}>Export JSON</Btn>
    </span>}>
      {err && <div class="line badc">{err}</div>}
      <KV k="Today">{cell('today')}</KV>
      <KV k="This month">{cell('month')}</KV>
      <KV k="All time">{cell('all')}</KV>
    </Sec>
  );
}

export function Projects({ vm }: { vm: Vm }) {
  const { s, be, go } = useApp();
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const add = () => { be.addProject(name); setName(''); setAdding(false); };
  if (na(s, 'projects')) return <Page><Head title="Projects" back={useBack()} /><NotYet /></Page>;
  return (
    <Page>
      <Head title="Projects" back={useBack()} acts={<><Btn sm icon="repro" disabled={!!s.syncing} onClick={() => be.syncProjects()}>{s.syncing ? 'Syncing…' : 'Sync'}</Btn><Btn sm icon="plus" onClick={() => setAdding(!adding)}>Add</Btn></>} />
      {adding && (
        <div class="line"><Field value={name} onInput={setName} label="Project name" placeholder="name" mono onEnter={add} /><Btn sm onClick={() => setAdding(false)}>Cancel</Btn><Btn sm kind="pri" onClick={add} disabled={!name.trim()}>Add</Btn></div>
      )}
      <div class="line"><span>Synced {s.sync.when}</span><code>{s.sync.remote}</code>{s.sync.rev && <code>{s.sync.rev}</code>}</div>
      {s.problems.projects && <div class="line badc">{s.problems.projects}</div>}
      {s.problems.conflicts && <div class="line badc" role="alert">{s.problems.conflicts}</div>}
      {(s.conflicts?.length ?? 0) > 0 && (
        <Sec title="Conflicts">{s.conflicts!.map(c => <ConflictPanel key={c.id} c={c} vm={vm} compact />)}</Sec>
      )}
      <Sec>
        <Table
          cols={[{ h: 'Project' }, { h: 'Repos', cls: 'x m' }, { h: 'SDKs', cls: 'x m' }, { h: 'MCP', cls: 'x m' }, { h: na(s, 'project-on') ? '' : `On ${vm.name}`, cls: 'e' }]}
          rows={s.projects.map(p => [
            <>{p.name}{p.conflict && <> <Tag warn>{conflictWord(s.conflicts?.find(c => c.profile === p.name))}</Tag></>}</>, p.repos.length, Object.entries(p.sdks).map(e => e.join(' ')).join(', ') || '–', p.mcp.length || '–',
            na(s, 'project-on') ? '' : <span onClick={e => e.stopPropagation()}><Switch on={vm.projectsOn.includes(p.name)} onChange={on => be.setProjectOn(vm.id, p.name, on)} label={`${p.name} on ${vm.name}`} /></span>,
          ])}
          onRow={i => go({ page: 'project', arg: s.projects[i].name })}
        />
      </Sec>
      <UpstreamRepos u={s.upstream ?? null} vm={vm} />
    </Page>
  );
}

/** Suggests a free local profile name when an upstream file collides with an existing local profile. */
function freeName(base: string, existing: Set<string>): string {
  for (let i = 2; i < 100; i++) {
    const next = `${base}-${i}`;
    if (!existing.has(next.toLowerCase())) return next;
  }
  return `${base}-imported`;
}

/** Remote upstream config repos (design 9.7): add/remove git URLs, import profiles, and check for updates. */
function UpstreamRepos({ u, vm }: { u: Upstream | null; vm: Vm }) {
  const { s, be } = useApp();
  const [adding, setAdding] = useState(false);
  const [url, setUrl] = useState('');
  const [ref, setRef] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [loadingId, setLoadingId] = useState<string | null>(null);
  const [picker, setPicker] = useState<UpstreamRepoFiles | null>(null);
  const [picked, setPicked] = useState<Record<string, boolean>>({});
  const [rename, setRename] = useState<Record<string, string>>({});
  const [importing, setImporting] = useState(false);
  const [importErr, setImportErr] = useState<string | null>(null);

  const openPicker = (res: UpstreamRepoFiles) => {
    const existing = new Set(s.projects.map(p => p.name.toLowerCase()));
    const names: Record<string, string> = {};
    for (const f of res.files) {
      if (f.existsLocally && !f.tracked) names[f.path] = freeName(f.name, existing);
    }
    setPicker(res);
    setPicked({});
    setRename(names);
    setImportErr(null);
  };

  const closeAdd = () => { setAdding(false); setUrl(''); setRef(''); setErr(null); };
  const closePicker = () => { setPicker(null); setPicked({}); setRename({}); setImportErr(null); };

  const addRepo = async () => {
    if (!url.trim() || busy) return;
    setBusy(true);
    setErr(null);
    try {
      const res = await be.addUpstreamRepo(url.trim(), ref.trim() || undefined);
      setAdding(false);
      setUrl('');
      setRef('');
      openPicker(res);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const openImport = async (id: string) => {
    if (loadingId) return;
    setLoadingId(id);
    setErr(null);
    try {
      openPicker(await be.listUpstreamFiles(id));
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setLoadingId(null);
    }
  };

  // Publishing this account's versions upstream: one commit, never forced; what came of it shows under the repository.
  const [pushing, setPushing] = useState<string | null>(null);
  const [pushed, setPushed] = useState<Record<string, { ok: boolean; text: string }>>({});
  const push = async (id: string) => {
    if (pushing) return;
    setPushing(id);
    try {
      const r = await be.pushUpstream(id);
      const left = r.results.filter(x => x.state !== 'pushed' && x.state !== 'up-to-date');
      const done = r.results.filter(x => x.state === 'pushed').map(x => x.profile);
      const text = (r.commit ? `Pushed ${done.join(', ')} to ${r.branch} (${r.commit.slice(0, 8)})` : 'Nothing to push; upstream has these versions')
        + (left.length ? `. Left out: ${left.map(x => `${x.profile} (${x.message ?? x.state})`).join(', ')}` : '');
      setPushed(p => ({ ...p, [id]: { ok: left.length === 0, text } }));
    } catch (e) {
      setPushed(p => ({ ...p, [id]: { ok: false, text: e instanceof Error ? e.message : String(e) } }));
    } finally {
      setPushing(null);
    }
  };

  const removeRepo = async (id: string) => {
    if (picker?.id === id) closePicker();
    try {
      await be.removeUpstreamRepo(id);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  };

  const selectable = picker ? picker.files.filter(f => f.valid && !f.tracked) : [];
  const selected = selectable.filter(f => picked[f.path]);
  const allSelected = selectable.length > 0 && selected.length === selectable.length;

  const toggleAll = () => {
    const next: Record<string, boolean> = {};
    if (!allSelected) for (const f of selectable) next[f.path] = true;
    setPicked(next);
  };

  const doImport = async () => {
    if (!picker || !selected.length || importing) return;
    setImporting(true);
    setImportErr(null);
    try {
      const req = selected.map(f => ({ path: f.path, as: f.existsLocally ? (rename[f.path] ?? '').trim() || undefined : undefined }));
      const res = await be.importUpstreamFiles(picker.id, req);
      const bad = res.results.filter(r => !['merged', 'up-to-date', 'conflict', 'waiting'].includes(r.state));
      if (bad.length) {
        setImportErr(bad.map(r => `${r.profile}: ${r.message ?? r.state}`).join('; '));
        const refreshed = await be.listUpstreamFiles(picker.id).catch(() => null);
        if (refreshed) openPicker(refreshed);
      } else {
        closePicker();
      }
    } catch (e) {
      setImportErr(e instanceof Error ? e.message : String(e));
    } finally {
      setImporting(false);
    }
  };

  const repos = u?.repos ?? [];
  return (
    <Sec
      title="Remote repos"
      right={
        <span class="acts">
          {repos.length > 0 && <Btn sm icon="repro" onClick={() => be.refreshUpstream()} disabled={u?.running}>{u?.running ? 'Checking…' : 'Check now'}</Btn>}
          <Btn sm icon="link" onClick={() => { if (adding) closeAdd(); else { closePicker(); setAdding(true); } }}>Add repo</Btn>
        </span>
      }
    >
      {adding && (
        <div class="upform">
          <Field value={url} onInput={setUrl} label="Git repository URL" placeholder="https://git.example.com/team/configs.git" mono wide onEnter={() => void addRepo()} />
          <div class="fr">
            <Field value={ref} onInput={setRef} label="Branch or ref (optional)" placeholder="Branch (default)" mono onEnter={() => void addRepo()} />
            <span class="grow" />
            <Btn sm onClick={closeAdd} disabled={busy}>Cancel</Btn>
            <Btn sm kind="pri" onClick={() => void addRepo()} disabled={!url.trim() || busy}>{busy ? 'Fetching…' : 'Fetch profiles'}</Btn>
          </div>
          {err && <div class="line"><span class="badc">{err}</span></div>}
        </div>
      )}
      {!adding && err && <div class="line"><span class="badc">{err}</span></div>}
      {picker && (
        <div class="upform">
          <div class="line">
            <span class="upurl"><span>Import from</span><code title={picker.url}>{picker.url}</code></span>
            <span class="grow" />
            {selectable.length > 1 && <Btn sm onClick={toggleAll} disabled={importing}>{allSelected ? 'Select none' : 'Select all'}</Btn>}
            <Btn sm onClick={closePicker} disabled={importing}>Close</Btn>
          </div>
          {picker.files.length === 0 ? (
            <div class="line">No profile JSON files found in <code>projects/</code> or the repository root.</div>
          ) : (
            <div class="uplist">
              {picker.files.map(f => {
                const canPick = f.valid && !f.tracked;
                const checked = Boolean(picked[f.path]);
                return (
                  <div class="r" key={f.path}>
                    <label class={`rl uppick ${canPick ? '' : 'd'}`}>
                      <input type="checkbox" checked={checked} disabled={!canPick || importing}
                        onChange={e => setPicked({ ...picked, [f.path]: e.currentTarget.checked })} />
                      <span class="m">{f.name}</span>
                      <span class="d m">{f.path}</span>
                    </label>
                    <span class="rr">
                      {!f.valid && <><Tag warn>invalid</Tag><span class="badc">{f.error}</span></>}
                      {f.valid && f.tracked && <Tag>{f.trackedAs && f.trackedAs !== f.name ? `tracked as ${f.trackedAs}` : 'tracked'}</Tag>}
                      {f.valid && !f.tracked && f.existsLocally && (
                        <>
                          <Tag warn>exists locally</Tag>
                          <Field value={rename[f.path] ?? ''} onInput={v => setRename({ ...rename, [f.path]: v })} label={`Import ${f.name} as`} placeholder="import as" mono />
                        </>
                      )}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
          {importErr && <div class="line"><span class="badc">{importErr}</span></div>}
          {selectable.length > 0 && (
            <div class="fr">
              <span class="grow" />
              <Btn sm kind="pri" disabled={selected.length === 0 || importing} onClick={() => void doImport()}>
                {importing ? 'Importing…' : selected.length ? `Import ${selected.length}` : 'Import'}
              </Btn>
            </div>
          )}
        </div>
      )}
      {repos.length === 0 && !adding && !picker && (
        <div class="line">Link a git repository to import and sync shared project profiles.</div>
      )}
      {repos.map(r => {
        const fileIssue = r.files.find(f => f.state in UPSTREAM_SAYS);
        const issue = r.error ?? (fileIssue ? `${fileIssue.profile}: ${fileIssue.message ?? UPSTREAM_SAYS[fileIssue.state]}` : null);
        return (
          <div key={r.id} class="uprepo">
            <Row l={<span class="upurl"><code title={r.url}>{r.url}</code>{r.ref && <Tag>{r.ref}</Tag>}</span>}>
              <span class="d">{r.files.length} {r.files.length === 1 ? 'profile' : 'profiles'}{u?.when ? ` · ${u.when}` : ''}</span>
              <Btn sm icon="save" onClick={() => void openImport(r.id)} disabled={loadingId === r.id}>{loadingId === r.id ? 'Fetching…' : 'Import'}</Btn>
              {r.files.length > 0 && <Confirm label={pushing === r.id ? 'Pushing…' : 'Push'} danger={false} disabled={pushing !== null}
                verb={`Push ${r.files.length} ${r.files.length === 1 ? 'profile' : 'profiles'} to ${r.ref ?? 'its default branch'}`} onYes={() => void push(r.id)} />}
              <Confirm label="Remove" verb="Remove" onYes={() => void removeRepo(r.id)} />
            </Row>
            {issue && <div class="line"><span class="badc">{issue}</span></div>}
            {r.files.filter(f => f.state === 'conflict' || f.state === 'waiting').map(f => {
              const c = s.conflicts?.find(x => x.profile === f.profile);
              return (
                <div key={f.profile} class="upfile">
                  <div class="line"><code>{f.path ?? f.profile}</code><Tag warn>{f.state}</Tag>{!c && <span class="d">{f.message ?? UPSTREAM_SAYS[f.state]}</span>}</div>
                  {c && <ConflictPanel c={c} vm={vm} compact />}
                </div>
              );
            })}
            {pushed[r.id] && <div class="line" role="status"><span class={pushed[r.id].ok ? 'okc' : 'badc'}>{pushed[r.id].text}</span></div>}
          </div>
        );
      })}
    </Sec>
  );
}

function ProjHead({ p, vm, cur }: { p: Profile; vm: Vm; cur: 'project' | 'file' }) {
  const { s, be, go } = useApp();
  const users = s.vms.filter(v => v.projectsOn.includes(p.name)).map(v => v.name);
  const del = <Confirm key={`delete-${p.name}`} label="Delete" icon="trash" verb={users.length ? `Delete; ${users.join(', ')} keep${users.length === 1 ? 's' : ''} what it installed` : `Delete ${p.name}`}
    onYes={() => { be.deleteProfile(p.name); go({ page: 'projects' }); }} />;
  return (
    <>
      <Head title={p.name} back={() => go({ page: 'projects' })} acts={<>{!na(s, 'project-on') && <><span class="d">On {vm.name}</span><Switch on={vm.projectsOn.includes(p.name)} onChange={on => be.setProjectOn(vm.id, p.name, on)} label={`${p.name} on ${vm.name}`} /></>}{del}</>} />
      {s.conflicts?.filter(c => c.profile === p.name).map(c => <ConflictPanel key={c.id} c={c} vm={vm} />)}
      {p.conflict && !s.conflicts?.some(c => c.profile === p.name) && <div class="line"><Tag warn>in conflict</Tag></div>}
      <Tabs items={[['project', 'Overview'], ['file', 'File']]} value={cur} onChange={t => go({ page: t, arg: p.name })} />
    </>
  );
}

/** How a conflict stands in a list: what the agent on it is doing, else that it waits. */
function conflictWord(c: ProfileConflict | undefined): string {
  if (c?.dispatch?.state === 'running') return `resolving in ${c.dispatch.vm}`;
  if (c?.dispatch?.state === 'failed') return 'conflict: the agent did not resolve it';
  return 'conflict';
}

/**
 * An open profile conflict: the fields in conflict, local, remote and the automatic merge side by side, and its
 * resolution: by the agent of a running VM (this VM by default; another can be picked), or by hand: keep local, take
 * remote, or edit the merge.
 */
function ConflictPanel({ c, vm, compact }: { c: ProfileConflict; vm?: Vm; compact?: boolean }) {
  const { s, be, toast } = useApp();
  const [open, setOpen] = useState(!compact);
  const [edit, setEdit] = useState<string | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const vms = s.vms.filter(v => running(v));
  const [pick, setPick] = useState<string | null>(vm && running(vm) ? vm.id : null);
  const d = c.dispatch;
  const resolving = d?.state === 'running';
  const resolve = (profile: Record<string, unknown> | null) => {
    if (busy) return;
    setBusy(true);
    void be.resolveConflict(c.id, profile).then(r => {
      setBusy(false);
      if (r.ok) { setEdit(null); setErr(''); toast(r.text); } else setErr(r.text);
    });
  };
  const submit = () => {
    if (edit === null) return;
    let o: unknown;
    try { o = JSON.parse(edit); } catch (e) { setErr(`Not valid JSON: ${(e as Error).message}`); return; }
    const bad = profileError(o);
    if (bad) { setErr(bad); return; }
    if ((o as { name?: unknown }).name !== c.profile) { setErr(`The name stays ${c.profile}`); return; }
    resolve(o as Record<string, unknown>);
  };
  const json = (v: Record<string, unknown> | null) => (v ? JSON.stringify(v, null, 2) : 'null');
  return (
    <div class="conflict" role="group" aria-label={`Conflict in ${c.profile}`}>
      <div class="line">
        <b>{c.profile}</b><span class="d">conflict in</span>{c.fields.map(f => <Tag warn>{f}</Tag>)}
        <span class="grow" />
        <Btn sm onClick={() => setOpen(!open)}>{open ? 'Hide sides' : 'Show sides'}</Btn>
      </div>
      {d && (
        <div class="line" role="status">
          {d.state === 'running' ? <><Dot s="busy" /><span>Resolving in {d.vm}…</span></>
            : d.state === 'resolved' ? <span class="okc">{d.message ?? `Resolved in ${d.vm}`}</span>
            : d.state === 'failed' ? <span class="badc">{d.message ?? `The agent in ${d.vm} did not resolve it`}</span>
            : <span class="d">{d.message ?? `An agent in ${d.vm} works on it`}</span>}
        </div>
      )}
      {open && (
        <div class="sides">
          <div><div class="side-h">Local{c.ours === null && <span class="d"> (deleted)</span>}</div><JsonView text={json(c.ours)} /></div>
          <div><div class="side-h">Remote{c.theirs === null && <span class="d"> (deleted)</span>}</div><JsonView text={json(c.theirs)} /></div>
          <div><div class="side-h">Auto-merged</div><JsonView text={json(c.merged)} /></div>
        </div>
      )}
      {err && <div class="blk bad row"><Icon n="x" /><span>{err}</span></div>}
      {edit !== null ? (
        <>
          <textarea class="code edit" spellcheck={false} aria-label={`Resolved ${c.profile} JSON`} value={edit} onInput={e => setEdit(e.currentTarget.value)}
            rows={Math.max(10, edit.split('\n').length + 1)} />
          <div class="line"><span class="grow" /><Btn sm onClick={() => { setEdit(null); setErr(''); }}>Cancel</Btn><Btn sm kind="pri" disabled={busy} onClick={submit}>Resolve</Btn></div>
        </>
      ) : (
        <div class="line wrap">
          {vms.length > 1 && <Select value={pick} opts={vms.map(v => ({ value: v.id, label: v.name }))} onChange={setPick} label="VM to resolve in" none="Any running VM" />}
          <Btn sm icon="fix" disabled={resolving || vms.length === 0} title={vms.length === 0 ? 'No VM is running' : undefined}
            onClick={() => be.dispatchConflict(c.id, pick ?? undefined)}>
            {resolving ? `Resolving in ${d!.vm}…` : d?.state === 'failed' ? 'Retry with agent' : 'Resolve with agent'}
          </Btn>
          {/* A side that deleted the profile resolves the conflict in favour of the deletion. */}
          <Btn sm disabled={busy || resolving} onClick={() => resolve(c.ours)}>{c.ours ? 'Keep local' : 'Keep local (delete)'}</Btn>
          <Btn sm disabled={busy || resolving} onClick={() => resolve(c.theirs)}>{c.theirs ? 'Take remote' : 'Take remote (delete)'}</Btn>
          <Btn sm icon="edit" disabled={busy || resolving} onClick={() => { setErr(''); setEdit(json(c.merged ?? c.ours ?? c.theirs ?? { name: c.profile })); }}>Edit &amp; resolve</Btn>
        </div>
      )}
    </div>
  );
}

/** The profile as its file holds it: the store's document, else the view without the backend's own fields. */
function profileText(p: Profile): string {
  if (p.doc) return JSON.stringify(p.doc, null, 2);
  const { revision: _r, conflict: _c, doc: _d, ...rest } = p;
  return JSON.stringify(rest, null, 2);
}

export function Project({ vm, name }: { vm: Vm; name?: string }) {
  const { s } = useApp();
  const p = s.projects.find(x => x.name === name) ?? s.projects[0];
  if (!p) return null;
  const tags = (xs: string[]) => (xs.length ? <div class="tags">{xs.map(x => <Tag>{x}</Tag>)}</div> : <div class="line">None</div>);
  return (
    <Page>
      <ProjHead p={p} vm={vm} cur="project" />
      <Sec title="Repositories"><Table cols={[{ h: 'URL', cls: 'w m' }, { h: 'Directory', cls: 'x m' }]} rows={p.repos.map(r => [r.url, '/root/repos/' + r.directory])} /></Sec>
      <div class="two">
        <Sec title="SDKs">{tags(Object.entries(p.sdks).map(e => e.join(' ')))}</Sec>
        <Sec title="Packages">{tags(p.hostPackages)}</Sec>
      </div>
      <Sec title="Provision commands" right={<Tag>every reprovision</Tag>}>
        {p.provisionCommands.length ? <pre class="code">{p.provisionCommands.map(c => <span class="l">{c}</span>)}</pre> : <div class="line">None</div>}
      </Sec>
      <Sec title="MCP servers"><Table cols={[{ h: 'Name' }, { h: 'Type', cls: 'x' }, { h: 'Command', cls: 'w m' }]} rows={p.mcp.map(m => [m.name, m.type, `${m.command} ${m.args.join(' ')}`])} /></Sec>
      <Sec title="Forwards"><Table cols={[{ h: 'Port', cls: 'm' }, { h: 'Label' }]} rows={p.forwards.map(f => [f.port, f.label])} /></Sec>
    </Page>
  );
}

/** Profile JSON with keys and punctuation coloured. */
function JsonView({ text }: { text: string }) {
  return (
    <pre class="code">
      {text.split('\n').map(line => {
        const parts: (string | preact.JSX.Element)[] = [];
        const re = /("(?:[^"\\]|\\.)*")(\s*:)?|([{}[\],])/g;
        let last = 0, m: RegExpExecArray | null;
        while ((m = re.exec(line))) {
          if (m.index > last) parts.push(line.slice(last, m.index));
          if (m[1] && m[2]) parts.push(<span class="k">{m[1]}</span>, <span class="p">{m[2]}</span>);
          else if (m[1]) parts.push(m[1]);
          else parts.push(<span class="p">{m[3]}</span>);
          last = re.lastIndex;
        }
        parts.push(line.slice(last));
        return <span class="l">{parts}</span>;
      })}
    </pre>
  );
}

export function ProjectFile({ vm, name }: { vm: Vm; name?: string }) {
  const { s, be, toast } = useApp();
  const p = s.projects.find(x => x.name === name) ?? s.projects[0];
  // The editor keeps the revision it was opened at; the save names it.
  const [edit, setEdit] = useState<{ text: string; revision: number | undefined } | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  if (!p) return null;
  const text = profileText(p);
  const save = () => {
    if (!edit || busy) return;
    let o: Profile;
    try {
      o = JSON.parse(edit.text) as Profile;
      const bad = profileError(o);
      if (bad) throw new Error(bad);
      if (o.name !== p.name) throw new Error('The name cannot change here');
    } catch (e) { setErr((e as Error).message); return; }
    setBusy(true);
    void be.saveProfile(p.name, o as unknown as Record<string, unknown>, edit.revision).then(r => {
      setBusy(false);
      if (r.ok) { setEdit(null); setErr(''); toast(r.text); }
      else if (r.changed) { setEdit(null); setErr(r.text); }
      else setErr(r.text);
    });
  };
  return (
    <Page>
      <ProjHead p={p} vm={vm} cur="file" />
      <div class="line">
        <code class="grow">/opt/construct/projects/{p.name}.json</code>
        {edit === null ? <><Btn sm icon="copy" onClick={() => { copy(text); toast('Copied'); }}>Copy</Btn><Btn sm icon="edit" onClick={() => { setErr(''); setEdit({ text, revision: p.revision }); }}>Edit</Btn></> : <><Btn sm onClick={() => { setEdit(null); setErr(''); }}>Cancel</Btn><Btn sm kind="pri" disabled={busy} onClick={save}>Save</Btn></>}
      </div>
      {err && <div class="blk bad row"><Icon n="x" /><span>{err}</span></div>}
      {edit === null ? <JsonView text={text} /> : (
        <textarea class="code edit" spellcheck={false} aria-label="Profile JSON" value={edit.text} onInput={e => setEdit({ ...edit, text: e.currentTarget.value })} rows={Math.max(12, edit.text.split('\n').length + 1)} />
      )}
    </Page>
  );
}

export function Connections({ vm }: { vm: Vm }) {
  const { s, be } = useApp();
  const can = s.device.can;
  const off = <span class="d">Not on this device</span>;
  const aliasOn = !!vm.link && aliasWritten(vm.link.sshConfig);
  return (
    <Page>
      <Head title="Connections" back={useBack()} />
      {vm.problems?.connection && <div class="line badc">{vm.problems.connection}</div>}
      <Sec title="Forwards">
        {na(s, 'forwards') ? <NotYet /> : <Table cols={[{ h: 'Port', cls: 'm' }, { h: 'Label' }, { h: 'To', cls: 'x' }, { h: 'Link', cls: 'x m' }, { h: '', cls: 'e' }]}
          rows={vm.forwards.map(f => [f.port, f.label, f.to, f.url, <>{f.url && <Btn sm icon="open" onClick={() => be.openForward(vm.id, f.port)}>Open</Btn>}{f.closable && <> <Btn sm onClick={() => be.closeForward(vm.id, f.id)}>Close</Btn></>}</>])} />}
      </Sec>
      <Sec title="SSH" right={vm.link && (aliasOn
        ? <Btn sm onClick={() => be.setSshAlias(vm.id, false)}>Remove alias</Btn>
        : <Btn sm onClick={() => be.setSshAlias(vm.id, true)}>Write alias</Btn>)}>
        <Row l={<>Terminal {vm.link && <span class="d m">{vm.link.alias}</span>}</>}><Btn sm icon="term" onClick={() => be.open(vm.id, 'ssh')} disabled={na(s, 'open') || !running(vm)} title={running(vm) ? undefined : NEEDS_RUNNING}>Connect</Btn></Row>
        {vm.link?.sshConfig === 'failed' && <div class="line badc">The alias could not be written to the SSH config</div>}
      </Sec>
      <Sec title="Sharing">
        <Row l={<>VS Code web <span class="d m">:{vm.vscodeWebLive?.port ?? 8000}</span></>}>{na(s, 'sharing') ? <span class="d">Not available yet</span> : <Switch on={vm.sharing.vscodeWeb} onChange={v => be.setSharing(vm.id, 'vscodeWeb', v)} label="VS Code web" />}</Row>
        {vm.vscodeWebLive && !vm.vscodeWebLive.applied && <div class="line d">{vscodeWebPending(vm.vscodeWebLive.problem)}</div>}
        <Row l={<>SMB share {vm.link?.share && <span class="d m">{vm.link.share}</span>}</>}>{can && !can.share ? off : <Switch on={vm.sharing.smb} onChange={v => be.setSharing(vm.id, 'smb', v)} label="SMB share" />}</Row>
        <Row l="Microphone">{can && !can.mic ? off : <Switch on={vm.sharing.mic} onChange={v => be.setSharing(vm.id, 'mic', v)} label="Microphone" />}</Row>
      </Sec>
    </Page>
  );
}

const withValue = (opts: readonly number[], v: number) => (opts.includes(v) || !v ? opts : [...opts, v].sort((a, b) => a - b));

export function Backups({ vm }: { vm: Vm }) {
  const { s, be } = useApp();
  return (
    <Page>
      <Head title="Backups" back={useBack()} acts={<>
        <Confirm label="Restore from file" danger={false} sm disabled={na(s, 'restore')} onYes={() => be.restoreBackupFile(vm.id)} />{' '}
        <Btn sm icon="plus" onClick={() => be.backupNow(vm.id)}>Back up now</Btn>
      </>} />
      <Sec title="Schedule">
        <Row l="Every"><Seg label="Every" opts={withValue([6, 12, 24], vm.backupSchedule.everyH)} labels={{ [vm.backupSchedule.everyH]: `${vm.backupSchedule.everyH} h`, 6: '6 h', 12: '12 h', 24: '24 h' }} value={vm.backupSchedule.everyH} onChange={v => be.setBackupSchedule(vm.id, { everyH: v })} /></Row>
        <Row l="Keep"><Seg label="Keep" opts={withValue([5, 10, 20], vm.backupSchedule.keep)} value={vm.backupSchedule.keep} onChange={v => be.setBackupSchedule(vm.id, { keep: v })} /></Row>
      </Sec>
      {vm.problems?.backups && <div class="line badc">{vm.problems.backups}</div>}
      <Sec>
        <Table cols={[{ h: 'When' }, { h: 'Kind', cls: 'x' }, { h: 'Size', cls: 'x m' }, { h: 'Files', cls: 'x m' }, { h: '', cls: 'e' }]}
          rows={vm.backups.map(b => [<>{b.at}{b.protected && <> <Tag>protected</Tag></>}</>, b.kind, b.size, b.files === null ? '–' : b.files.toLocaleString('en-US'), <>
            <button type="button" class={`lk ${b.pinned ? 'on' : ''}`} aria-pressed={b.pinned} title="Protect" aria-label="Protect" onClick={() => be.pinBackup(vm.id, b.id, !b.pinned)}><Icon n="lock" /></button>{' '}
            <Btn sm icon="save" title="Save to this PC" onClick={() => be.saveBackupFile(vm.id, b.id)}>Save</Btn>{' '}
            <Confirm key={`restore-${b.id}`} label="Restore" danger={false} disabled={na(s, 'restore')} onYes={() => be.restoreBackup(vm.id, b.id)} />{' '}
            <Confirm key={`delete-${b.id}`} label="Delete" icon="trash" verb={b.protected ? 'Delete protected' : 'Delete'} onYes={() => be.deleteBackup(vm.id, b.id)} />
          </>])} />
      </Sec>
    </Page>
  );
}

type Tab = 'res' | 'svc' | 'id' | 'agents';

export function Settings({ vm }: { vm: Vm }) {
  const { s, be, route, go, toast } = useApp();
  const host = s.hosts.find(h => h.id === vm.hostId);
  const tab = (route.arg as Tab) || 'res';
  const [hw, setHw] = useState<{ memGb: number; cpus: number } | null>(null);
  const st = vm.settings;
  const save = (patch: SettingsPatch) => be.saveSettings(vm.id, patch);
  const wantHw = hw ?? { memGb: st.hw.memGb, cpus: st.hw.cpus };
  const draft = hw ? hwChange({ memGb: st.hw.memGb, cpus: st.hw.cpus }, hw) : '';
  const pendingRestart = hwChange(vm.appliedHw, { memGb: st.hw.memGb, cpus: st.hw.cpus });
  const svc = <K extends keyof VmSettings['services']>(k: K, v: VmSettings['services'][K]) => save({ services: { [k]: v } });
  const inp = (label: string, value: string, onSave: (v: string) => void) => <BlurField label={label} value={value} onSave={onSave} />;
  const tag = (g: keyof VmSettings) => <Tag>{groupApplies(g)}</Tag>;

  const body: Record<Tab, () => preact.JSX.Element> = {
    res: () => (
      <>
        <Sec title="Hardware" right={tag('hw')}>
          <Row l={<>Memory <span class="d">GB</span></>}><Seg label="Memory" opts={withValue([8, 16, 32, 64], wantHw.memGb)} value={wantHw.memGb} onChange={v => setHw({ ...wantHw, memGb: v })} /></Row>
          <Row l="vCPUs"><Seg label="vCPUs" opts={withValue([2, 4, 8, 16], wantHw.cpus)} value={wantHw.cpus} onChange={v => setHw({ ...wantHw, cpus: v })} /></Row>
          {draft && (
            <div class="blk warn row restart">
              <b class="grow">{draft}{vm.saved ? ' — applies once powered off (saved state discarded)' : ''}</b>
              <Btn sm onClick={() => setHw(null)}>Cancel</Btn>
              {vm.saved
                ? <Btn sm kind="pri" onClick={() => { be.saveSettings(vm.id, { hw: hw! }, 'later'); setHw(null); }}>Save</Btn>
                : <>
                    <Btn sm onClick={() => { be.saveSettings(vm.id, { hw: hw! }, 'later'); setHw(null); }}>Later</Btn>
                    <Btn sm kind="pri" icon="power" onClick={() => { be.saveSettings(vm.id, { hw: hw! }, 'now'); setHw(null); }}>Restart now</Btn>
                  </>}
            </div>
          )}
          {na(s, 'vm-boot') ? null : <>
          <Row l="Checkpoints">{vm.checkpointsSupported === false
            ? <span class="d">Not on this host</span>
            : <Switch on={st.hw.checkpoints} onChange={v => save({ hw: { checkpoints: v } })} label="Checkpoints" disabled={vm.checkpointsSupported === undefined} />}</Row>
          {/* The host starts a VM with itself when the VM's idle policy keeps it running; it is not switched here. */}
          <Row l="Start with host"><span class="d" title="Follows the idle policy below">{st.hw.startWithHost ? 'Yes' : 'No'}, by the idle policy</span></Row>
          </>}
          {na(s, 'vm-services') ? null : <SwapSize value={st.swap.sizeGb} tag={tag('swap')} onSave={v => save({ swap: { sizeGb: v } })} />}
        </Sec>
        {host?.admin && host.storageMoveSupported && (
          <Sec title="Storage">
            <MoveDiskRow hostId={host.id} vmName={vm.name} diskPath={vm.diskPath} hostDefaultPath={host.vmStorageRoot} disabled={activeJob(s, vm.id)?.state === 'running'} />
          </Sec>
        )}
        <Sec title="Disk and system" right={tag('disk')}>
          {na(s, 'vm-disk') ? <NotYet /> : <><DiskSize vm={vm} onSave={diskGb => save({ disk: { diskGb } })} />
          <Row l="Ubuntu"><span class="d">{st.disk.ubuntu || '24.04'} LTS, set by the host</span></Row></>}
        </Sec>
        <IdleSettings idle={st.idle} onSave={idle => save({ idle })} />
        <DeleteOwnVm vm={vm} />
      </>
    ),
    svc: () => na(s, 'vm-services') ? <Sec title="Services"><NotYet /></Sec> : (
      <Sec title="Services" right={tag('services')}>
        <Row l="T3 Code"><Switch on={st.services.t3Code} onChange={v => svc('t3Code', v)} label="T3 Code" /></Row>
        <Row l={<>T3 Code web over HTTPS <span class="d m">:5178</span></>}>
          <Switch on={st.services.t3Web} disabled={!st.services.t3Code} title={st.services.t3Code ? undefined : 'Runs only while T3 Code is on'} onChange={v => svc('t3Web', v)} label="T3 Code web over HTTPS" />
        </Row>
        <Row l="T3 Code channel">
          <Seg label="T3 Code channel" opts={['stable', 'nightly'] as const} labels={{ stable: 'Stable', nightly: 'Nightly' }} value={st.services.t3Channel} onChange={v => svc('t3Channel', v)} />
        </Row>
        <Row l="Construct's T3 Code build"><Switch on={st.services.t3Patched} onChange={v => svc('t3Patched', v)} label="Construct's T3 Code build" title="Construct integration, voice input and OpenCode monitoring" /></Row>
        <Row l="Approve tool requests by itself">
          <Switch on={st.services.t3AutoApprove} disabled={!st.services.t3Patched} title={st.services.t3Patched ? 'Questions and sign-ins still ask' : 'Needs Construct\'s T3 Code build'} onChange={v => svc('t3AutoApprove', v)} label="Approve tool requests by itself" />
        </Row>
        <Row l="T3 Code on another machine">
          <Btn sm icon="copy" onClick={() => be.t3Link(vm.id).then(url => { copy(url); toast('Pairing link copied; it works once, for ten minutes'); },
            (e: unknown) => toast(e instanceof Error ? e.message : 'No pairing link'))}>Copy link</Btn>
        </Row>
        <Row l={<>VS Code web <span class="d m">:8000</span></>}><Switch on={st.services.vscodeWeb} onChange={v => svc('vscodeWeb', v)} label="VS Code web" /></Row>
        <Row l="VS Code tunnel"><Switch on={st.services.vscodeTunnel} onChange={v => svc('vscodeTunnel', v)} label="VS Code tunnel" /></Row>
        <Row l={<>SMB share <span class="d m">Z:</span></>}><Switch on={st.services.smb} onChange={v => svc('smb', v)} label="SMB share" /></Row>
        <Row l="Microphone"><Switch on={st.services.mic} onChange={v => svc('mic', v)} label="Microphone" /></Row>
        <Row l="Claude Code live streaming"><Switch on={st.services.claudeLive} onChange={v => svc('claudeLive', v)} label="Claude Code live streaming" /></Row>
        <Row l="OpenCode background watcher"><Switch on={st.services.opencodeWatcher} onChange={v => svc('opencodeWatcher', v)} label="OpenCode background watcher" /></Row>
        <Row l={<>T3 Code address via your own proxy <Tag>applies now</Tag></>}>{na(s, 't3-proxy') ? <span class="d">Not available yet</span> : <ProxyUrl value={st.services.t3ProxyUrl} onSave={v => svc('t3ProxyUrl', v)} />}</Row>
      </Sec>
    ),
    id: () => na(s, 'vm-services') ? <Sec title="Git"><NotYet /></Sec> : (
      <>
        <Sec title="Git" right={tag('identity')}>
          <Row l="Name">{inp('Git name', st.identity.gitName, v => save({ identity: { gitName: v } }))}</Row>
          <Row l="Email">{inp('Git email', st.identity.gitEmail, v => save({ identity: { gitEmail: v } }))}</Row>
          <Row l="Keep credentials on the VM"><Switch on={st.identity.keepCredentials} onChange={v => save({ identity: { keepCredentials: v } })} label="Keep credentials on the VM" /></Row>
        </Sec>
        <Sec title="Login">
          <Row l={<>Password <span class="d m">agent</span></>}>{na(s, 'vm-password') ? <span class="d">Not available yet</span> : <PasswordChange vm={vm} />}</Row>
          <Row l={<>Chat history in backups <span class="d">days</span></>}>{na(s, 'vm-history') ? <span class="d">Not available yet</span> : <Seg label="Chat history" opts={HISTORY.includes(st.identity.historyDays) ? HISTORY : [...HISTORY.slice(0, -1), st.identity.historyDays, 'all']} labels={{ all: 'All' }} value={st.identity.historyDays} onChange={v => save({ identity: { historyDays: v } })} />}</Row>
        </Sec>
      </>
    ),
    agents: () => {
      const busy = activeJob(s, vm.id)?.state === 'running';
      return (
        <Sec title="Coding agents" right={<>{tag('agents')}{vm.agents.some(agentBehind) && !na(s, 'agent-update') && <Btn sm disabled={busy} onClick={() => be.updateAgents(vm.id)}>Update all</Btn>}</>}>
          {vm.problems?.agents && <div class="line badc">{vm.problems.agents}</div>}
          <Table cols={[{ h: 'Agent' }, { h: 'Version', cls: 'm' }, { h: 'Latest', cls: 'x m' }, { h: '' }, { h: 'On', cls: 'e' }]}
            rows={[
              ...AGENTS.map(a => {
                const r = na(s, 'agents') ? undefined : vm.agents.find(x => x.id === a.tool);
                return [a.name, r?.version ?? '–', r ? (agentBehind(r) ? <Tag warn>{r.latest}</Tag> : r.latest) : '–',
                  st.agents[a.id] && !na(s, 'agents') ? <SignInCell vm={vm} agent={a} /> : '',
                  <Switch on={st.agents[a.id]} onChange={v => save({ agents: { [a.id]: v } })} label={a.name} />];
              }),
              // T3 Code is on in Services; its version shows here with the agents it runs.
              ...vm.agents.filter(r => !AGENTS.some(a => a.tool === r.id)).map(r => [r.name, r.version, agentBehind(r) ? <Tag warn>{r.latest}</Tag> : r.latest, '', '']),
            ]} />
          {s.signIn?.vmId === vm.id && <SignInBlock si={s.signIn} />}
        </Sec>
      );
    },
  };
  return (
    <Page>
      <Head title="Settings" back={useBack()} />
      {pendingRestart && !draft && (
        <div class="blk warn row">
          <b class="grow">{pendingRestart}{vm.saved ? ' — applies once powered off (saved state discarded)' : ''}</b>
          {!vm.saved && <Btn sm kind="pri" icon="power" onClick={() => be.restart(vm.id)}>Restart now</Btn>}
        </div>
      )}
      <Tabs items={[['res', 'Resources'], ['svc', 'Services'], ['id', 'Identity'], ['agents', 'Agents']]} value={tab} onChange={t => go({ page: 'settings', arg: t })} />
      {vm.problems?.settings && tab !== 'agents' && <div class="line badc">{vm.problems.settings}</div>}
      {body[tab]()}
    </Page>
  );
}

/** The T3 Code proxy address: Apply (or Enter) writes what the field holds into the VM, even when it is the stored address
    (a retry after a write that failed); Clear removes it, also one the VM holds on its own. Red with the rule in its tooltip
    while it is not an http(s) origin. */
function ProxyUrl({ value, onSave }: { value: string; onSave: (v: string) => void }) {
  const [typed, setTyped] = useState<string | null>(null);
  const send = proxySubmission(typed, value);
  const bad = send === null;
  const dirty = typed !== null && send !== value;
  const apply = (v: string | null) => { if (v === null) return; setTyped(null); onSave(v); };
  return (
    <span class="acts one">
      <input class={`in m ${bad ? 'bad' : ''}`} aria-label="T3 Code address via your own proxy" aria-invalid={bad} placeholder="https://t3.example.net:8443"
        title={PROXY_URL_ERROR} value={typed ?? value} onInput={e => setTyped(e.currentTarget.value)} onKeyDown={e => { if (e.key === 'Enter') apply(send); if (e.key === 'Escape') setTyped(null); }} />
      <Btn sm kind={dirty ? 'pri' : undefined} disabled={bad} title="Writes it into the running VM now" onClick={() => apply(send)}>Apply</Btn>
      <Btn sm title="Removes the address, also one the VM holds on its own" onClick={() => apply('')}>Clear</Btn>
    </span>
  );
}

/** Deleting the user's own VM, in place: with child VMs they are named and the VM's name is typed. */
function DeleteOwnVm({ vm }: { vm: Vm }) {
  const { be, go } = useApp();
  const [asking, setAsking] = useState(false);
  const [typed, setTyped] = useState('');
  const yes = () => { be.deleteVm(vm.id); go({ page: 'home' }); };
  const kids = vm.children.map(c => c.name);
  return (
    <Sec title="Delete">
      <Row l={<>Delete {vm.name} <span class="d">with everything on it</span></>}>
        {!kids.length ? <Confirm label="Delete VM" icon="trash" verb={`Delete ${vm.name}`} onYes={yes} />
          : !asking ? <Btn sm icon="trash" onClick={() => setAsking(true)}>Delete VM</Btn>
            : (
              <span class="confirm col">
                <span class="d">Its child VMs go too: {kids.join(', ')}</span>
                <Field value={typed} onInput={setTyped} label={`Type ${vm.name}`} placeholder={vm.name} mono />
                <span class="confirm"><Btn sm onClick={() => { setAsking(false); setTyped(''); }}>Cancel</Btn><Btn sm kind="red" disabled={typed !== vm.name} onClick={yes}>Delete all</Btn></span>
              </span>
            )}
      </Row>
    </Sec>
  );
}

/** A text setting that saves when it loses focus or on Enter. */
function BlurField({ label, value, onSave }: { label: string; value: string; onSave: (v: string) => void }) {
  const [v, setV] = useState(value);
  const commit = () => { if (v !== value) onSave(v); };
  return <input class="in m" aria-label={label} value={v} onInput={e => setV(e.currentTarget.value)} onBlur={commit} onKeyDown={e => { if (e.key === 'Enter') commit(); }} />;
}

/** The swap file size, saved on blur or Enter. It shows the stored value unless something was typed, so only a
    typed value is ever saved, also one equal to the shown `auto` that is only the default; the field turns red while
    the typed value is not one the guest takes. What it takes is in the field's tooltip (finding 25). */
const HISTORY = ['30', '90', 'all'];

/** Why a VS Code web switch has not reached the VM yet. */
function vscodeWebPending(problem: string | null): string {
  if (problem === 'vm-not-running') return 'Saved; it starts with the VM.';
  if (problem === 'not-installed') return 'Saved; installed at the next reprovision.';
  return 'Saved; the VM did not take it now, it applies at its next start.';
}

/** The disk size the next reinstall builds, within what the host allows; a disk is never resized in place. */
function DiskSize({ vm, onSave }: { vm: Vm; onSave: (gb: number) => void }) {
  const d = vm.diskSize;
  const [typed, setTyped] = useState<string | null>(null);
  const [bad, setBad] = useState(false);
  const value = d?.desiredGb ?? vm.settings.disk.diskGb;
  const commit = () => {
    if (typed === null) return;
    const n = Number(typed.trim());
    const ok = Number.isInteger(n) && n >= (d?.minGb ?? 8) && n <= (d?.maxGb ?? 8192);
    setBad(!ok);
    if (!ok) return;
    setTyped(null);
    if (n !== value) onSave(n);
  };
  return (
    <>
      <Row l={<>Disk <span class="d">GB</span></>}>
        <input class={`in m short ${bad ? 'bad' : ''}`} aria-label="Disk" aria-invalid={bad} inputMode="numeric"
          title={d ? `${d.minGb} to ${d.maxGb} GB on this host` : undefined} value={typed ?? String(value)}
          onInput={e => setTyped(e.currentTarget.value)} onBlur={commit} onKeyDown={e => { if (e.key === 'Enter') commit(); }} />
        {d && <span class="d"> of up to {d.maxGb}</span>}
      </Row>
      {bad && d && <div class="line badc">Between {d.minGb} and {d.maxGb} GB on this host</div>}
      {d?.pending && <div class="line d">Now {d.currentGb} GB; the next reinstall builds {d.desiredGb} GB</div>}
    </>
  );
}

function SwapSize({ value, tag, onSave }: { value: string; tag: preact.JSX.Element; onSave: (v: string) => void }) {
  const [typed, setTyped] = useState<string | null>(null);
  const [bad, setBad] = useState(false);
  const commit = () => {
    if (typed === null) return;
    const n = swapSize(typed);
    setBad(n === null);
    if (n === null) return;
    setTyped(null);
    onSave(n);
  };
  return (
    <Row l={<>Swap file <span class="d">GB</span> {tag}</>}>
      <input class={`in m short ${bad ? 'bad' : ''}`} aria-label="Swap file" aria-invalid={bad} title="auto: half the RAM, at most 8 GB · 0: none" value={typed ?? value}
        onInput={e => setTyped(e.currentTarget.value)} onBlur={commit} onKeyDown={e => { if (e.key === 'Enter') commit(); }} />
    </Row>
  );
}

/** Per-VM idle policy: honors host/user caps, disables Never when capped, and allows custom minute values. */
function IdleSettings({ idle, onSave }: { idle: VmSettings['idle']; onSave: (v: Partial<VmSettings['idle']>) => void }) {
  const maxMin = idle.maxMin && idle.maxMin > 0 ? idle.maxMin : 0;
  const forced = Boolean(idle.forced || maxMin > 0);
  const isNever = idle.then === 'never';
  const [typed, setTyped] = useState<string | null>(null);
  const [bad, setBad] = useState(false);

  const basePresets = [15, 30, 60, 120].filter(m => !maxMin || m <= maxMin);
  const withCap = maxMin && !basePresets.includes(maxMin) ? [...basePresets, maxMin].sort((a, b) => a - b) : basePresets;
  const presets = withValue(withCap, idle.afterMin);

  const commit = () => {
    if (typed === null) return;
    const trimmed = typed.trim();
    const n = Number(trimmed);
    const valid = trimmed !== '' && Number.isInteger(n) && n >= 1 && (!maxMin || n <= maxMin);
    setBad(!valid);
    if (!valid) return;
    setTyped(null);
    if (n !== idle.afterMin) onSave({ afterMin: n });
  };

  const onThen = (next: 'save' | 'shutdown' | 'never') => {
    setTyped(null);
    setBad(false);
    if (next === 'never') {
      onSave({ then: 'never', afterMin: 0 });
    } else if (idle.afterMin < 1) {
      onSave({ then: next, afterMin: maxMin ? Math.min(60, maxMin) : 60 });
    } else {
      onSave({ then: next });
    }
  };

  const neverDisabled = forced
    ? { never: maxMin ? `Limited to at most ${maxMin} min` : 'Idling is required by this host' }
    : undefined;

  return (
    <Sec title="When idle" right={forced ? <Tag>{maxMin ? `max ${maxMin} min` : 'required by host'}</Tag> : undefined}>
      {isNever
        ? <Row l="After"><span class="d">Never idles; starts with the host</span></Row>
        : (
          <Row l={<>After <span class="d">{maxMin ? `min, at most ${maxMin}` : 'min'}</span></>}>
            <span class="confirm">
              <Seg label="Idle after" opts={presets} value={idle.afterMin} onChange={v => { setTyped(null); setBad(false); onSave({ afterMin: v }); }} />
              <input class={`in m short ${bad ? 'bad' : ''}`} aria-label="Idle after custom minutes" aria-invalid={bad} inputMode="numeric"
                title={maxMin ? `1 to ${maxMin} min` : '1 or more min'} value={typed ?? (idle.afterMin > 0 ? String(idle.afterMin) : '')}
                onInput={e => { setTyped(e.currentTarget.value); setBad(false); }} onBlur={commit}
                onKeyDown={e => { if (e.key === 'Enter') commit(); if (e.key === 'Escape') { setTyped(null); setBad(false); } }} />
            </span>
          </Row>
        )}
      {bad && <div class="line badc">{maxMin ? `Enter a whole number between 1 and ${maxMin} minutes.` : 'Enter a whole number of minutes (at least 1).'}</div>}
      <Row l="Then"><Seg label="Then" opts={['save', 'shutdown', 'never'] as const} labels={{ save: 'Save', shutdown: 'Shut down', never: 'Never' }} disabled={neverDisabled} value={idle.then} onChange={onThen} /></Row>
    </Sec>
  );
}

function PasswordChange({ vm }: { vm: Vm }) {
  const { be } = useApp();
  const [open, setOpen] = useState(false);
  const [v, setV] = useState('');
  if (!open) return <Btn sm onClick={() => setOpen(true)}>Change</Btn>;
  return (
    <span class="confirm">
      <Field type="password" value={v} onInput={setV} label="New password" placeholder="New password" />
      <Btn sm onClick={() => { setOpen(false); setV(''); }}>Cancel</Btn>
      <Btn sm kind="pri" disabled={v.length < 8} onClick={() => { be.setVmPassword(vm.id, v); setOpen(false); setV(''); }}>Save</Btn>
    </span>
  );
}

export { KV };
