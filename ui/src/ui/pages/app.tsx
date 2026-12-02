import { useEffect, useState } from 'preact/hooks';
import type { FirstRunRequest, HostProbe, Microphone, Scheme, ThemeMode, UpgradeStep } from '../../backend/types';
import { shortVersion, updateDue, updateParts } from '../../model/update';
import { convertRows } from '../../model/upgrade';
import { SCHEME_ORDER, SCHEMES } from '../../model/tokens';
import { AGENTS, agentList, agentSwitches, DEFAULT_AGENTS } from '../../model/settings';
import { Icon } from '../icons';
import { Bar, Btn, Confirm, Copyable, Field, Head, KV, Page, Row, Sec, Seg, Select, Switch, Table, Tag } from '../kit';
import { copy, na, useApp } from '../ctx';
import { EverythingBlock, JobBlock, SignInBlock } from '../blocks';
import { SignInCell } from './vm';

/* Construct: the one Update, the parts it covers, preferences, this device. Then creating a VM and the
   one-time upgrade dialog. */

export function Construct() {
  const { s, be, surf, go } = useApp();
  const parts = updateParts(s);
  const due = updateDue(s);
  const to = parts.find(p => p.to)?.to;
  return (
    <Page>
      <Head title="Construct" back={surf === 'phone' ? () => go({ page: 'home' }) : undefined} />
      {due && !s.everything?.running && (
        <div class="blk row upd">
          <div class="bh grow"><b class="m">{shortVersion(s.version, s.prefs.channel)} → {to && shortVersion(to, s.prefs.channel)}</b></div>
          <Btn kind="pri" icon="up" onClick={() => be.updateEverything()}>Update</Btn>
        </div>
      )}
      {s.everything && <EverythingBlock e={s.everything} />}
      <Sec>
        <Table cols={[{ h: 'Part' }, { h: 'Version', cls: 'm' }, { h: 'After', cls: 'e m' }]}
          rows={parts.map(p => [p.name, <span title={p.version}>{shortVersion(p.version)}</span>, p.to ? <span class="warnc" title={p.to}>{shortVersion(p.to, s.prefs.channel)}</span> : p.note === 'admin' ? <Tag>by its admin</Tag> : p.note === 'channel' ? <Tag>other channel</Tag> : '–'])} />
      </Sec>
      <Sec title="Preferences">
        <Row l="Channel">{na(s, 'channel') ? <span class="d">Not available yet</span> : s.prefs.channel === 'stable' || s.prefs.channel === 'nightly'
          ? <Seg label="Channel" opts={['stable', 'nightly'] as const} labels={{ stable: 'Stable', nightly: 'Nightly' }} value={s.prefs.channel} onChange={channel => be.setPrefs({ channel })} />
          : <code class="m">{s.prefs.channel}</code>}</Row>
        <Row l="Automatic updates"><Switch on={s.prefs.autoUpdate} onChange={autoUpdate => be.setPrefs({ autoUpdate })} label="Automatic updates" /></Row>
        <Row l="Theme"><Seg<ThemeMode> label="Theme" opts={['auto', 'light', 'dark']} labels={{ auto: 'Auto', light: 'Light', dark: 'Dark' }} value={s.prefs.theme} onChange={theme => be.setPrefs({ theme })} /></Row>
        <Row l="Colours">
          <span class="swatches" role="radiogroup" aria-label="Colours">
            {SCHEME_ORDER.map(k => <SchemeSwatch k={k} on={s.prefs.scheme === k} onPick={() => be.setPrefs({ scheme: k })} />)}
          </span>
        </Row>
        {!na(s, 'os-prefs') && (!s.device.can || s.device.can.startWithOs) && <Row l="Start with Windows"><Switch on={s.prefs.startWithOs} onChange={startWithOs => be.setPrefs({ startWithOs })} label="Start with Windows" /></Row>}
        {!na(s, 'notifications') && <Row l="Notifications"><Switch on={s.prefs.notifications} onChange={notifications => be.setPrefs({ notifications })} label="Notifications" /></Row>}
        {(!s.device.can || s.device.can.mic) && <MicDevice />}
      </Sec>
      <Sec title="This device">
        <KV k="Name">{s.device.name}</KV>
        <KV k="Version">{s.version}</KV>
        {s.device.sshKey && <SshKey text={s.device.sshKey} />}
        <Row l="Recovery code"><Reveal /></Row>
        <Row l="Log"><Btn sm icon="log" onClick={() => be.openLog()} disabled={na(s, 'log')}>Open</Btn></Row>
      </Sec>
    </Page>
  );
}

/** This device's SSH public key, which its engines authorize on the user's VMs; wrapped, with copy. */
function SshKey({ text }: { text: string }) {
  const { toast } = useApp();
  return (
    <div class="line key">
      <span>SSH key</span>
      <code class="grow sel brk">{text}</code>
      <Btn sm icon="copy" onClick={() => { copy(text); toast('Copied'); }}>Copy</Btn>
    </div>
  );
}

function SchemeSwatch({ k, on, onPick }: { k: Scheme; on: boolean; onPick: () => void }) {
  const t = SCHEMES[k].dark;
  return (
    <button type="button" role="radio" aria-checked={on} class={`swatch ${on ? 'on' : ''}`} title={SCHEMES[k].label} aria-label={SCHEMES[k].label} onClick={onPick}>
      <i style={{ background: t.side }}><b style={{ background: t.sidepri }} /></i>
    </button>
  );
}

/** The capture device the microphone passthrough records from (`construct.micDevice`); the system default unless chosen.
    A chosen device that is gone shows as its id and records from the default until it is back. */
function MicDevice() {
  const { s, be } = useApp();
  const [devices, setDevices] = useState<Microphone[] | null>(null);
  useEffect(() => { let live = true; void be.microphones().then(d => { if (live) setDevices(d); }, () => { if (live) setDevices([]); }); return () => { live = false; }; }, [be]);
  const chosen = s.prefs.micDevice ?? null;
  const opts = (devices ?? []).map(d => ({ value: d.id, label: d.isDefault ? `${d.name} (default)` : d.name }));
  if (chosen && !opts.some(o => o.value === chosen)) opts.push({ value: chosen, label: devices ? 'A device not connected now' : 'Reading…' });
  return <Row l="Microphone"><Select label="Microphone" value={chosen} none="System default" opts={opts} onChange={micDevice => be.setPrefs({ micDevice })} /></Row>;
}

/** The recovery code shown in place for a minute, with copy. Where the backend cannot show the code again
    (`code-reveal`), the button makes a new one after a confirm in place; the old one stops working. */
function Reveal() {
  const { s, be, toast } = useApp();
  const [code, setCode] = useState<string[] | null>(null);
  const [left, setLeft] = useState(0);
  useEffect(() => {
    if (!code) return;
    const t = setInterval(() => setLeft(l => { if (l <= 1) { setCode(null); return 0; } return l - 1; }), 1000);
    return () => clearInterval(t);
  }, [code]);
  const show = () => {
    void Promise.resolve(be.showRecoveryCode()).then(c => { setCode(c); setLeft(60); }, (e: Error) => toast(e.message));
  };
  if (!code) return na(s, 'code-reveal') ? <Confirm label="New code" danger={false} onYes={show} /> : <Btn sm onClick={show}>Show</Btn>;
  return (
    <span class="confirm">
      <code class="m">{code.join(' ')}</code>
      <span class="d m">{left}s</span>
      <Btn sm icon="copy" title="Copy" onClick={() => { copy(code.join(' ')); toast('Copied'); }} />
      <Btn sm icon="save" title="Save as a file" onClick={() => be.exportRecoveryCode('file', code)} disabled={na(s, 'export-code')} />
      <Btn sm icon="print" title="Print" onClick={() => be.exportRecoveryCode('print', code)} disabled={na(s, 'export-code')} />
      <Btn sm onClick={() => setCode(null)}>Hide</Btn>
    </span>
  );
}

/** A host's certificate fingerprint as the agent read it, to compare with the one its admin sees, before the
    host is added. */
export function PinConfirm({ probe, onYes, onNo }: { probe: HostProbe; onYes: () => void; onNo: () => void }) {
  return (
    <div class="blk pin" role="group" aria-label="Host fingerprint">
      <div class="bh"><Icon n="shield" /><b class="m">{probe.url}</b></div>
      <code class="m sel fp">{probe.pin.match(/.{1,4}/g)?.join(' ')}</code>
      <div class="two"><Btn onClick={onNo}>Cancel</Btn><Btn kind="pri" onClick={onYes}>It matches</Btn></div>
    </div>
  );
}

/** Probing a host and holding what it presented until the user confirms it; a new address starts over. */
export function usePin() {
  const { be } = useApp();
  const [probe, setProbe] = useState<HostProbe | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const check = (address: string, then: (p: HostProbe) => void) => {
    setBusy(true); setErr('');
    void be.probeHost(address).then(p => { setBusy(false); then(p); }, (e: Error) => { setBusy(false); setErr(e.message); });
  };
  const reset = () => { setProbe(null); setErr(''); };
  return { probe, setProbe, busy, err, check, reset };
}

/** After Create (S34, S35): the job; when it is done, Sign in for each chosen agent (none is required) and Continue;
    then the ready screen with T3 Code, recommended, and VS Code. The route holds the step, so a VM tab or a
    reload comes back to it: #/create/<vm>, #/create/<vm>/ready. */
function Created({ vmId, ready }: { vmId: string; ready: boolean }) {
  const { s, be, go, surf, selectVm, vm: current } = useApp();
  const vm = s.vms.find(v => v.id === vmId);
  // The new VM is the one the window shows, also after a reload or a link.
  useEffect(() => { if (vm && current?.id !== vm.id) selectVm(vm.id); }, [vm?.id]);
  // The create job, or the retry that followed it when it failed.
  const job = s.jobs.filter(j => j.vmId === vmId).at(-1);
  const back = surf === 'phone' ? () => go({ page: 'home' }) : undefined;
  if (!vm || !job || job.state !== 'done') return (
    <Page>
      <Head title="New VM" back={back} />
      {vm && job && job.state !== 'stopped' ? <JobBlock job={job} vm={vm} />
        : s.createError || job?.state === 'stopped' ? <div class="line"><span class="badc grow">{s.createError ?? 'Stopped'}</span><Btn sm onClick={() => go({ page: 'create' })}>Back</Btn></div>
        : <div class="blk job"><div class="bh"><Icon n="repro" /><b>Creating</b></div><Bar pct={0} /></div>}
    </Page>
  );
  const chosen = AGENTS.filter(a => vm.settings.agents[a.id]);
  if (!ready && chosen.length) return (
    <Page>
      <Head title="Sign in" back={back} />
      <div class="blk form narrow">
        <div>{chosen.map(a => <Row l={a.name}><SignInCell vm={vm} agent={a} /></Row>)}</div>
        {s.signIn?.vmId === vm.id && <SignInBlock si={s.signIn} />}
        <Btn kind="pri" icon="right" onClick={() => go({ page: 'create', arg: vm.id, tab: 'ready' })}>Continue</Btn>
      </div>
    </Page>
  );
  return (
    <Page>
      <Head title={`${vm.name} is ready`} back={back} />
      <div class="blk form narrow ready">
        <Btn kind="pri" icon="open" onClick={() => be.open(vm.id, 't3')} disabled={na(s, 'open')}>T3 Code<Tag>recommended</Tag></Btn>
        <Btn icon="code" onClick={() => be.open(vm.id, 'vscode')} disabled={na(s, 'open')}>VS Code</Btn>
      </div>
    </Page>
  );
}

export function CreateVm() {
  const { route } = useApp();
  if (route.page === 'create' && route.arg) return <Created vmId={route.arg} ready={route.tab === 'ready'} />;
  return <CreateForm />;
}

function CreateForm() {
  const { s, be, go, selectVm, surf } = useApp();
  const [where, setWhere] = useState<'local' | 'remote'>('local');
  const [name, setName] = useState('');
  const [addr, setAddr] = useState('');
  const [choice, setSignIn] = useState<'windows' | 'token'>('windows');
  // Windows sign-in only where this device runs Windows; elsewhere the token.
  const signIn = na(s, 'windows-sign-in') ? 'token' : choice;
  const [token, setToken] = useState('');
  const [agents, setAgents] = useState(() => agentSwitches(DEFAULT_AGENTS));
  const pin = usePin();
  const taken = s.vms.some(v => v.name === name.trim());
  const valid = /^[a-z][a-z0-9-]{1,30}$/.test(name.trim()) && !taken && (where === 'local' || (addr.trim() && (signIn === 'windows' || token.trim())));
  const send = (confirmed?: string) => {
    const id = be.createVm({ where, name: name.trim(), hostAddress: addr.trim(), signIn, token: signIn === 'token' ? token.trim() : '', pin: confirmed, agents: agentList(agents) });
    if (!id) { go({ page: 'home' }); return; }
    selectVm(id);
    go({ page: 'create', arg: id });
  };
  // A remote host is added only with the fingerprint the user confirmed; a known one needs no confirm.
  const create = () => {
    if (!valid || pin.busy) return;
    if (where === 'local') { send(); return; }
    pin.check(addr.trim(), p => { if (p.known && signIn === 'token' && !token.trim()) send(); else pin.setProbe(p); });
  };
  return (
    <Page>
      <Head title="New VM" back={surf === 'phone' || s.vms.length ? () => go({ page: 'home' }) : undefined} />
      <div class="blk form narrow">
        <Seg label="Where" opts={['local', 'remote'] as const} labels={{ local: 'This PC', remote: 'Remote host' }} value={where} onChange={setWhere} />
        <label class="lab">Name<Field value={name} onInput={v => setName(v.toLowerCase())} label="Name" placeholder="name" mono wide onEnter={create} /></label>
        {taken && <span class="badc">Taken</span>}
        {where === 'remote' && (
          <>
            <label class="lab">Host address<Field value={addr} onInput={v => { setAddr(v); pin.reset(); }} label="Host address" placeholder="https://host:8443" mono wide /></label>
            {!na(s, 'windows-sign-in') && <Seg label="Sign-in" opts={['windows', 'token'] as const} labels={{ windows: 'Windows sign-in', token: 'Token' }} value={signIn} onChange={setSignIn} />}
            {signIn === 'token' && <Field type="password" value={token} onInput={setToken} label="Token" placeholder="Token" mono wide />}
          </>
        )}
        <span class="lab">Coding agents</span>
        <div>{AGENTS.map(a => <Row l={a.name}><Switch on={agents[a.id]} onChange={v => setAgents({ ...agents, [a.id]: v })} label={a.name} /></Row>)}</div>
        {pin.err && <span class="badc">{pin.err}</span>}
        {s.createError && <span class="badc">{s.createError}</span>}
        {where === 'remote' && pin.probe
          ? <PinConfirm probe={pin.probe} onNo={pin.reset} onYes={() => { const p = pin.probe!; pin.reset(); send(p.pin); }} />
          : <Btn kind="pri" icon="plus" disabled={!valid || pin.busy} onClick={create}>Create</Btn>}
      </div>
    </Page>
  );
}

/** Windows must restart to turn on Hyper-V before the engine step can go on: one line, Restart now (the agent
    restarts Windows) or later. Nothing goes on by itself afterwards; the step is there again. */
function RestartLine({ text }: { text: string }) {
  const { be } = useApp();
  return (
    <div class="blk row restart" role="status">
      <b class="grow">{text}</b>
      <Btn sm onClick={() => be.restartForEngine(false)}>Later</Btn>
      <Btn sm kind="pri" icon="power" onClick={() => be.restartForEngine(true)}>Restart now</Btn>
    </div>
  );
}

/** A running step's one bar: a few words and a percentage (R2, R7). */
function StepBar({ p }: { p: { pct: number; label: string } }) {
  return (
    <div class="wprog" role="progressbar" aria-label={p.label} aria-valuenow={p.pct} aria-valuemin={0} aria-valuemax={100}>
      <div class="bh"><b>{p.label}</b><span class="m">{p.pct}%</span></div>
      <Bar pct={p.pct} />
    </div>
  );
}

const STEPS: [UpgradeStep, string][] = [['engine', 'New Construct'], ['recovery', 'Recovery code'], ['close', 'Close programs'], ['convert', 'Moving over']];

/** The one-time upgrade dialog (first screen of the window): the agent's steps in their order, each with its state;
    a failed step shows its error in place with Retry. Continue runs the step the backend reports, never another.
    A running step shows one bar with a few words (R2, R7). Once converted the normal screens take over at once (R9). */
export function Upgrade() {
  const { s, be, toast } = useApp();
  const u = s.upgrade;
  const [stored, setStored] = useState(false);
  const [deviceName, setDeviceName] = useState(s.device.name);
  // A new code (shown again after a reload or a replaced one) is confirmed anew.
  useEffect(() => setStored(false), [u?.code?.join('-')]);
  if (!u) return null;
  const at = STEPS.findIndex(x => x[0] === u.step);
  const top = (
    <>
      <span class="brand"><Icon n="cube" />The Construct</span>
      <ol class="steps">{STEPS.map((x, i) => <li class={i < at ? 'ok' : i === at ? 'on' : ''}>{x[1]}</li>)}</ol>
    </>
  );
  const wl = (icon: preact.ComponentChildren, label: string, right?: preact.ComponentChildren, cls = '') => <div class={`wl ${cls}`}>{icon}<span>{label}</span>{right}</div>;
  const problem = u.error && <div class="line badc" role="alert">{u.error}</div>;
  const progress = u.progress && <StepBar p={u.progress} />;
  const next = (label: string, icon: 'right' | 'open' = 'right', disabled = false) => (
    <Btn kind="pri" icon={u.error ? 'retry' : icon} disabled={u.running || disabled} onClick={() => be.upgradeNext({ deviceName })}>{u.running ? 'Working' : u.error ? 'Retry' : label}</Btn>
  );
  if (u.step === 'engine') return (
    <div class="solo">{top}<h3>This is the new Construct</h3>
      <div class="wz"><div class="cap">New</div>
        {wl(<Icon n="monitor" />, 'Completely reworked UI')}
        {wl(<Icon n="repro" />, 'One-Click Updates')}
        {wl(<Icon n="key" />, 'Auth Agents through Construct')}
        {wl(<Icon n="fix" />, 'Better Reprovision / Reinstall')}
      </div>
      {u.found && (
        <div class="wz"><div class="cap">Comes along</div>
          <KV k="VMs">{u.found.vms.length ? u.found.vms.map((v, i) => (
            <>{i > 0 && ', '}{v}{u.found!.stayOld.includes(v) && <span class="d"> (stays on its host's old Construct)</span>}</>
          )) : '–'}</KV>
          <KV k="Projects">{u.found.profiles}</KV><KV k="Key vault">{u.found.vault ? 'Yes' : 'No'}</KV>
        </div>
      )}
      {progress}
      {problem}
      {u.restart
        ? <RestartLine text={u.restart} />
        : <div class="wft"><span />{next('Continue')}</div>}
    </div>
  );
  if (u.step === 'recovery' && u.code) {
    const code = u.code;
    return (
      <div class="solo">{top}<h3>Recovery code</h3>
        <div class="codebox">{code.map(c => <span>{c}</span>)}</div>
        <div class="three">
          <Btn icon="copy" onClick={() => { copy(code.join('-')); toast('Copied'); }}>Copy</Btn>
          <Btn icon="save" onClick={() => be.exportRecoveryCode('file', code)} disabled={na(s, 'export-code')}>Save</Btn>
          <Btn icon="print" onClick={() => be.exportRecoveryCode('print', code)} disabled={na(s, 'export-code')}>Print</Btn>
        </div>
        <label class="bf check"><input type="checkbox" checked={stored} onChange={e => setStored(e.currentTarget.checked)} /><span>I stored it</span></label>
        {problem}
        <Btn kind="pri" disabled={!stored || u.running} onClick={() => be.upgradeNext()}>Continue</Btn>
      </div>
    );
  }
  if (u.step === 'recovery') return (
    <div class="solo">{top}<h3>Recovery code</h3>
      <div class="d">The recovery code is needed to restore your key vault if something happens to your PC. Store it somewhere safe.</div>
      <div class="blk form">
        <label class="lab">Device name<Field value={deviceName} onInput={setDeviceName} label="Device name" placeholder="Device name" wide onEnter={() => deviceName.trim() && be.upgradeNext({ deviceName })} /></label>
      </div>
      {problem}
      <div class="wft"><span class="d"><Icon n="key" />Shown once</span>{next('Continue', 'right', !deviceName.trim())}</div>
    </div>
  );
  if (u.step === 'close') return (
    <div class="solo">{top}<h3>Close these programs</h3>
      <div class="wz">{u.writers.length ? u.writers.map(w => wl(<i class="ring" />, w, <span class="rv">Open</span>, 'wait')) : wl(<Icon n="check" />, 'All closed', undefined, 'ok')}</div>
      {problem}
      <div class="wft"><span class="d"><Icon n="repro" />Waiting</span></div>
    </div>
  );
  return (
    <div class="solo">{top}<h3>Moving over</h3>
      {u.items.length > 0 && (
        <div class="wz">
          {convertRows(u.items).map(it => wl(it.state === 'done' || it.state === 'skipped' ? <Icon n="check" /> : it.state === 'running' ? <Icon n="repro" /> : it.state === 'failed' ? <Icon n="x" /> : <i class="ring" />, it.name,
            <>{it.count && <span class={`rv ${it.group ? 'm' : ''} ${it.state === 'failed' ? 'badc' : ''}`} title={it.count}>{it.count}</span>}{it.state === 'running' && it.pct > 0 && <Bar pct={it.pct} />}</>,
            it.state === 'done' || it.state === 'skipped' ? 'ok' : it.state === 'waiting' ? 'wait' : ''))}
        </div>
      )}
      {progress}
      {problem}
      <div class="wft"><span />{next('Move over')}</div>
    </div>
  );
}

const FR_STEPS: [string, string][] = [['start', 'Sign in'], ['code', 'Recovery code'], ['done', 'Done']];

/** First run of a device without an identity (11.6): a new account with its recovery code, pairing with a
    device that has one, or recovery with the code. Creating the first VM follows on the normal screens. */
export function FirstRun() {
  const { s, be, toast } = useApp();
  const f = s.firstRun;
  const [how, setHow] = useState<FirstRunRequest['how']>('setup');
  const [where, setWhere] = useState<'this-pc' | 'remote'>('this-pc');
  const [address, setAddress] = useState(f?.localAddress ?? '');
  const [deviceName, setDeviceName] = useState('');
  const [token, setToken] = useState('');
  const [choice, setSignIn] = useState<'windows' | 'token'>('token');
  const signIn = na(s, 'windows-sign-in') ? 'token' : choice;
  const [account, setAccount] = useState('');
  const [code, setCode] = useState('');
  const [stored, setStored] = useState(false);
  const pin = usePin();
  useEffect(() => setStored(false), [f?.code?.join('-')]);
  if (!f) return null;
  const at = f.step === 'code' ? 1 : 0;
  const top = (
    <>
      <span class="brand"><Icon n="cube" />The Construct</span>
      <ol class="steps">{FR_STEPS.map((x, i) => <li class={i < at ? 'ok' : i === at ? 'on' : ''}>{x[1]}</li>)}</ol>
    </>
  );
  if (f.step === 'code' && f.code) return (
    <div class="solo">{top}<h3>Recovery code</h3>
      <div class="codebox">{f.code.map(c => <span>{c}</span>)}</div>
      {f.account && <KV k="Account"><span class="m sel">{f.account}</span></KV>}
      <div class="three">
        <Btn icon="copy" onClick={() => { copy(f.code!.join('-')); toast('Copied'); }}>Copy</Btn>
        <Btn icon="save" onClick={() => be.exportRecoveryCode('file', f.code!, f.account)} disabled={na(s, 'export-code')}>Save</Btn>
        <Btn icon="print" onClick={() => be.exportRecoveryCode('print', f.code!, f.account)} disabled={na(s, 'export-code')}>Print</Btn>
      </div>
      <label class="bf check"><input type="checkbox" checked={stored} onChange={e => setStored(e.currentTarget.checked)} /><span>I stored it</span></label>
      {f.problem && <div class="line badc" role="alert">{f.problem}</div>}
      <Btn kind="pri" disabled={!stored || f.busy} onClick={() => be.firstRunNext()}>Continue</Btn>
    </div>
  );
  if (f.step === 'code') return (
    <div class="solo">{top}<h3>Recovery code</h3>
      {f.problem && <div class="line badc" role="alert">{f.problem}</div>}
      <Btn kind="pri" icon="retry" disabled={f.busy} onClick={() => be.firstRunNext()}>{f.busy ? 'Working' : 'Retry'}</Btn>
    </div>
  );
  if (f.step === 'pairing' && f.pairing) return (
    <div class="solo">{top}<h3>Pair with your other device</h3>
      <div class="wz"><div class="cap">Code</div><Copyable text={f.pairing.code} /></div>
      <div class="words row">{f.pairing.words.map(w => <span>{w}</span>)}</div>
      <div class="wft"><span class="d"><Icon n="repro" />Waiting for the other device</span><Btn onClick={() => be.firstRunNext()}>Cancel</Btn></div>
    </div>
  );
  const here = !!f.thisPc && where === 'this-pc';
  const whereSeg = f.thisPc && <Seg label="Where" opts={['this-pc', 'remote'] as const} labels={{ 'this-pc': 'This PC', remote: 'Remote host' }} value={where} onChange={setWhere} />;
  // This PC: a new account on its engine, set up here first with one admin prompt; the name is all there is to type.
  if (here) {
    const goHere = () => { if (deviceName.trim() && !f.busy) be.firstRunStart({ how: 'setup', where: 'this-pc', address: '', deviceName }); };
    return (
      <div class="solo">{top}<h3>This device</h3>
        <div class="blk form">
          {whereSeg}
          <label class="lab">Device name<Field value={deviceName} onInput={setDeviceName} label="Device name" placeholder="Device name" wide onEnter={goHere} /></label>
          {f.problem && <span class="badc" role="alert">{f.problem}</span>}
        </div>
        {f.busy && f.progress && <StepBar p={f.progress} />}
        {f.restart
          ? <RestartLine text={f.restart} />
          : (
            <div class="wft">
              {f.thisPc === 'setup' ? <span class="d"><Icon n="shield" />One admin prompt</span> : <span />}
              <Btn kind="pri" icon={f.problem ? 'retry' : 'right'} disabled={!deviceName.trim() || f.busy} onClick={goHere}>{f.busy ? 'Working' : f.problem ? 'Retry' : 'Continue'}</Btn>
            </div>
          )}
      </div>
    );
  }
  const valid = address.trim() && deviceName.trim() && (how !== 'setup' || signIn === 'windows' || token.trim()) && (how !== 'recover' || (account.trim() && code.trim()));
  const start = (confirmed?: string) => be.firstRunStart({ how, address, deviceName, signIn, token: signIn === 'token' ? token : '', account, code, pin: confirmed });
  // The engine on this machine is trusted as found; another host only with the fingerprint the user confirmed.
  const go = () => {
    if (!valid || f.busy || pin.busy) return;
    if (f.localAddress && address.trim() === f.localAddress) { start(); return; }
    pin.check(address.trim(), p => { if (p.known && how !== 'setup') start(); else pin.setProbe(p); });
  };
  return (
    <div class="solo">{top}<h3>This device</h3>
      <div class="blk form">
        {whereSeg}
        <Seg label="How" opts={['setup', 'pair', 'recover'] as const} labels={{ setup: 'New account', pair: 'Pair with a device', recover: 'Recovery code' }} value={how} onChange={setHow} />
        <label class="lab">Host address<Field value={address} onInput={v => { setAddress(v); pin.reset(); }} label="Host address" placeholder="https://host:8443" mono wide /></label>
        <label class="lab">Device name<Field value={deviceName} onInput={setDeviceName} label="Device name" placeholder="Device name" wide /></label>
        {how === 'setup' && !na(s, 'windows-sign-in') && <Seg label="Sign-in" opts={['windows', 'token'] as const} labels={{ windows: 'Windows sign-in', token: 'Token' }} value={signIn} onChange={setSignIn} />}
        {how === 'setup' && signIn === 'token' && <label class="lab">Token<Field type="password" value={token} onInput={setToken} label="Token" placeholder="Token" mono wide /></label>}
        {how === 'recover' && (
          <>
            <label class="lab">Account<Field value={account} onInput={setAccount} label="Account" placeholder="Account" mono wide /></label>
            <label class="lab">Recovery code<Field type="password" value={code} onInput={setCode} label="Recovery code" placeholder="XXXX-XXXX-…" mono wide onEnter={go} /></label>
          </>
        )}
        {(f.problem || pin.err) && <span class="badc">{pin.err || f.problem}</span>}
        {pin.probe
          ? <PinConfirm probe={pin.probe} onNo={pin.reset} onYes={() => { const p = pin.probe!; pin.reset(); start(p.pin); }} />
          : <Btn kind="pri" icon="right" disabled={!valid || f.busy || pin.busy} onClick={go}>{f.busy ? 'Working' : 'Continue'}</Btn>}
      </div>
    </div>
  );
}
