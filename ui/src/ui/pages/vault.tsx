import { useEffect, useRef, useState } from 'preact/hooks';
import { QrCode, QrSquare, Icon } from '../icons';
import { Btn, Confirm, Field, Head, NotYet, Page, Row, Sec, Seg, Switch, Table, Tabs, Tag } from '../kit';
import { copy, na, useApp } from '../ctx';
import type { Page as P } from '../../model/route';
import type { PhonePairingResult, RevealedSecret, Secret, SecretUpdate } from '../../backend/types';
import { running } from '../../model/vm';

/* The key vault: secrets, access (leases), devices with pairing and revocation, history. */

function VaultTabs({ cur }: { cur: P }) {
  const { go } = useApp();
  return <Tabs items={[['vault', 'Secrets'], ['access', 'Access'], ['devices', 'Devices'], ['history', 'History']]} value={cur} onChange={t => go({ page: t })} />;
}

/** A secret's value (and username, if set) shown in place for half a minute, with copy; it lives only in this element's state. */
function RevealValue({ name }: { name: string }) {
  const { be, toast } = useApp();
  const [revealed, setRevealed] = useState<RevealedSecret | null>(null);
  const [left, setLeft] = useState(0);
  // Each Show and each Hide starts a new turn; an answer that arrives for an older turn is dropped.
  const turn = useRef(0);
  const hide = () => { turn.current++; setRevealed(null); };
  useEffect(() => () => { turn.current++; }, []);
  useEffect(() => {
    if (revealed === null) return;
    const t = setInterval(() => setLeft(l => { if (l <= 1) { setRevealed(null); return 0; } return l - 1; }), 1000);
    return () => clearInterval(t);
  }, [revealed]);
  if (revealed === null) return <Btn sm onClick={() => {
    const mine = ++turn.current;
    void be.revealSecret(name).then(v => { if (turn.current === mine) { setRevealed(v); setLeft(30); } }, (e: Error) => toast(e.message));
  }}>Show</Btn>;
  return (
    <span class="confirm">
      {revealed.username && (
        <span class="reveal-part">
          <span class="d">user</span>
          <code class="m sel reveal-user">{revealed.username}</code>
          <Btn sm icon="copy" title="Copy username" onClick={() => { copy(revealed.username); toast('Copied username'); }} />
        </span>
      )}
      <span class="reveal-part">
        <code class="m sel reveal">{revealed.value}</code>
        <Btn sm icon="copy" title={revealed.username ? 'Copy value' : 'Copy'} onClick={() => { copy(revealed.value); toast(revealed.username ? 'Copied value' : 'Copied'); }} />
      </span>
      <span class="d m">{left}s</span>
      <Btn sm onClick={hide}>Hide</Btn>
    </span>
  );
}

/** Edits a secret's username and/or value in place; fields are emptied when it closes. */
function EditSecret({ name, hasUsername }: { name: string; hasUsername: boolean }) {
  const { be, toast } = useApp();
  const [open, setOpen] = useState(false);
  const [u, setU] = useState('');
  const [v, setV] = useState('');
  const [initialU, setInitialU] = useState<string | null>(null);
  const [touchedU, setTouchedU] = useState(false);
  const [loadingU, setLoadingU] = useState(false);
  const turn = useRef(0);
  const touchedRef = useRef(false);
  useEffect(() => () => { turn.current++; }, []);
  const close = () => {
    turn.current++;
    touchedRef.current = false;
    setOpen(false);
    setU('');
    setV('');
    setInitialU(null);
    setTouchedU(false);
    setLoadingU(false);
  };
  const start = () => {
    const mine = ++turn.current;
    touchedRef.current = false;
    setTouchedU(false);
    setU('');
    setV('');
    setOpen(true);
    if (!hasUsername) { setInitialU(''); setLoadingU(false); return; }
    setInitialU(null);
    setLoadingU(true);
    void be.revealSecret(name).then(r => {
      if (turn.current !== mine) return;
      // Keep only the username for editing; discard the secret value immediately.
      setInitialU(r.username);
      setLoadingU(false);
      if (!touchedRef.current) setU(r.username);
    }, (e: Error) => {
      if (turn.current !== mine) return;
      setLoadingU(false);
      toast(e.message);
    });
  };
  const trimmedU = u.trim();
  const uChanged = initialU !== null ? trimmedU !== initialU : touchedU;
  const canSave = !loadingU && (!!v || uChanged);
  const save = () => {
    if (!canSave) return;
    const change: SecretUpdate = {};
    if (uChanged) change.username = trimmedU;
    if (v) change.value = v;
    be.updateSecret(name, change);
    close();
  };
  if (!open) return <Btn sm onClick={start}>Edit</Btn>;
  return (
    <span class="confirm">
      <Field value={u} onInput={val => { touchedRef.current = true; setTouchedU(true); setU(val); }}
        label={`Username of ${name}`} placeholder={loadingU ? 'Loading username…' : 'Username (optional)'} mono onEnter={save} />
      <Field type="password" value={v} onInput={setV} label={`New value of ${name}`} placeholder="New value (optional)" onEnter={save} />
      <Btn sm onClick={close}>Cancel</Btn>
      <Btn sm kind="pri" disabled={!canSave} onClick={save}>Save</Btn>
    </span>
  );
}

export function Secrets() {
  const { s, be } = useApp();
  const [adding, setAdding] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [n, setN] = useState(''), [note, setNote] = useState(''), [user, setUser] = useState(''), [val, setVal] = useState('');
  const taken = s.secrets.some(x => x.name === n.trim());
  const close = () => { setAdding(false); setN(''); setNote(''); setUser(''); setVal(''); };
  const add = () => { be.addSecret(n, note, val, user); close(); };
  return (
    <Page>
      <Head title="Key vault" acts={!na(s, 'vault') && <Btn sm icon="plus" onClick={() => (adding ? close() : setAdding(true))}>Add</Btn>} />
      <VaultTabs cur="vault" />
      {na(s, 'vault') && <NotYet />}
      {adding && (
        <div class="blk form">
          <div class="fr"><Field value={n} onInput={setN} label="Name" placeholder="name" mono /><Field value={note} onInput={setNote} label="Note" placeholder="Note" /></div>
          <Field value={user} onInput={setUser} label="Username" placeholder="Username (optional)" mono wide />
          <Field type="password" value={val} onInput={setVal} label="Value" placeholder="Value" wide />
          <div class="bf">{taken ? <span class="badc">Exists already</span> : <span />}<Btn sm onClick={close}>Cancel</Btn><Btn sm kind="pri" disabled={!n.trim() || !val || taken} onClick={add}>Save</Btn></div>
        </div>
      )}
      {s.problems.secrets && <div class="line badc">{s.problems.secrets}</div>}
      {!na(s, 'vault') && <Sec>
        {s.secrets.length ? (
          <table class="tb secrets">
            <thead><tr><th>Secret</th><th class="t">Note</th><th class="x">In use</th><th class="x">Last</th><th class="a" title={AUTO_TIP}>Auto</th><th class="e" /></tr></thead>
            <tbody>{s.secrets.map(x => <SecretRow key={x.name} x={x} open={open === x.name} onToggle={() => setOpen(open === x.name ? null : x.name)} />)}</tbody>
          </table>
        ) : <div class="line">None</div>}
      </Sec>}
    </Page>
  );
}

/** The auto-approve column is headed "Auto", as narrow as its switches; the whole meaning is in the tooltip. */
const AUTO_TIP = 'Auto-approve: agents can read this secret without asking';

/** One secret on one line, its note cut with an ellipsis (whole on hover); opened, the whole note and what can be done
    with it (finding 23). */
function SecretRow({ x, open, onToggle }: { x: Secret; open: boolean; onToggle: () => void }) {
  const { be } = useApp();
  const used = x.usedBy.join(', ') || '–';
  return (
    <>
      <tr class={`go ${open ? 'open' : ''}`} tabIndex={0} aria-expanded={open} onClick={onToggle} onKeyDown={(e: KeyboardEvent) => { if (e.key === 'Enter') onToggle(); }}>
        <td class="m">{x.name}</td>
        <td class="t" title={x.note}>{x.note}</td>
        <td class="x u" title={used}>{used}</td>
        <td class="x">{x.last}</td>
        <td class="a" onClick={e => e.stopPropagation()}><Switch on={x.auto} onChange={v => be.setAutoApprove(x.name, v)} label={`Auto-approve ${x.name}`} title={AUTO_TIP} /></td>
        <td class="e"><Icon n="down" /></td>
      </tr>
      {open && (
        <tr class="more-row">
          <td colSpan={6}>
            <div class="sx">
              {(x.note || x.hasUsername) && (
                <div class="smeta">
                  {x.note && <p class="note sel">{x.note}</p>}
                  {x.hasUsername && <Tag>with username</Tag>}
                </div>
              )}
              <span class="acts"><RevealValue name={x.name} /> <EditSecret name={x.name} hasUsername={x.hasUsername} /> <Confirm label="Delete" onYes={() => be.deleteSecret(x.name)} /></span>
            </div>
          </td>
        </tr>
      )}
    </>
  );
}

export function Access() {
  const { s, be } = useApp();
  return (
    <Page>
      <Head title="Key vault" />
      <VaultTabs cur="access" />
      {s.problems.requests && <div class="line badc">{s.problems.requests}</div>}
      {na(s, 'vault') ? <NotYet /> : <Sec>
        <Table cols={[{ h: 'Secret', cls: 'm' }, { h: 'VM' }, { h: 'Reason', cls: 'x' }, { h: 'Left', cls: 'm' }, { h: '', cls: 'e' }]}
          rows={s.leases.map(l => [l.secret, l.vmName, l.reason || '–', l.left, na(s, 'take-back') ? '' : <Btn sm onClick={() => be.takeBack(l.id)}>Take back</Btn>])} />
      </Sec>}
      {!na(s, 'vault') && <PendingScrubs />}
    </Page>
  );
}

/** Secrets the user's VMs still have to scrub after their lease ended (names only). A VM that is gone or never comes back
    keeps them waiting; Forget stops waiting, and copies of those secrets may stay on that VM. A scrub the VM already
    received ("in progress") may still finish there after Forget; it is just never sent again. */
function PendingScrubs() {
  const { s, be } = useApp();
  const scrubs = s.scrubs ?? [];
  if (!scrubs.length) return null;
  const hostName = (id: string) => s.hosts.find(h => h.id === id)?.name ?? id;
  const many = new Set(scrubs.map(x => x.hostId)).size > 1;
  return (
    <Sec title="Waiting to be scrubbed">
      <Table cols={[{ h: 'VM' }, { h: 'Secrets', cls: 'm' }, { h: 'Since', cls: 'x' }, { h: '', cls: 'e' }]}
        rows={scrubs.map(x => [
          <>{x.vm}{many && <span class="d"> on {hostName(x.hostId)}</span>}{x.delivered && <> <span title="The VM already has this scrub; it may still finish there even after Forget."><Tag>in progress</Tag></span></>}</>,
          x.names.join(', '), x.since,
          <Confirm key={`forget-${x.hostId}-${x.vm}`} label="Forget" verb={x.delivered ? `Forget; work already sent to ${x.vm} may still finish, other copies may stay` : `Forget; copies may stay on ${x.vm}`} onYes={() => be.forgetScrubs(x.hostId, x.vm)} />,
        ])} />
    </Sec>
  );
}

/** Paired phones (vault approvers on each host) and inline one-link pairing for key vault + T3 Code. */
function PhoneApprovers() {
  const { s, be, vm: selectedVm, toast } = useApp();
  const [open, setOpen] = useState(false);
  const [hostId, setHostId] = useState('');
  const [label, setLabel] = useState('Phone');
  const [vmId, setVmId] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [result, setResult] = useState<PhonePairingResult | null>(null);
  const turn = useRef(0);
  useEffect(() => () => { turn.current++; }, []);

  if (na(s, 'vault') || s.hosts.length === 0) return null;

  const defaultHostId = () => {
    if (selectedVm && s.hosts.some(h => h.id === selectedVm.hostId)) return selectedVm.hostId;
    return s.hosts.find(h => h.lan === undefined)?.id ?? s.hosts[0].id;
  };
  const defaultVmFor = (hid: string) => {
    const onHost = s.vms.filter(v => v.hostId === hid);
    if (selectedVm && selectedVm.hostId === hid && running(selectedVm)) return selectedVm.id;
    return onHost.find(running)?.id ?? '';
  };

  const activeHostId = hostId && s.hosts.some(h => h.id === hostId) ? hostId : defaultHostId();
  const hostVms = s.vms.filter(v => v.hostId === activeHostId);
  const activeVmId = vmId && hostVms.some(v => v.id === vmId) ? vmId : '';

  const start = () => {
    const hid = defaultHostId();
    setHostId(hid);
    setLabel('Phone');
    setVmId(defaultVmFor(hid));
    setErr('');
    setResult(null);
    setOpen(true);
  };
  const close = () => {
    turn.current++;
    setOpen(false);
    setBusy(false);
    setErr('');
    setResult(null);
  };
  const pickHost = (hid: string) => {
    setHostId(hid);
    setVmId(defaultVmFor(hid));
    setErr('');
  };
  const submit = () => {
    if (busy || !label.trim()) return;
    const mine = ++turn.current;
    setBusy(true);
    setErr('');
    void be.pairPhone(activeHostId, label.trim(), activeVmId || null).then(r => {
      if (turn.current !== mine) return;
      setBusy(false);
      setResult(r);
    }, (e: unknown) => {
      if (turn.current !== mine) return;
      setBusy(false);
      setErr(e instanceof Error ? e.message : 'Could not create pairing link');
    });
  };

  const hostLabels = Object.fromEntries(s.hosts.map(h => [h.id, h.name]));
  const vmLabels: Record<string, string> = { '': 'None' };
  for (const v of hostVms) vmLabels[v.id] = running(v) ? v.name : `${v.name} (stopped)`;

  return (
    <Sec title="Phones" right={!open && <Btn sm icon="phone" onClick={start}>Pair phone</Btn>}>
      {open && !result && (
        <div class="blk form phone-form">
          {s.hosts.length > 1 && (
            <Row l="Host">
              <Seg label="Host" opts={s.hosts.map(h => h.id)} labels={hostLabels} value={activeHostId} onChange={pickHost} />
            </Row>
          )}
          <Row l="Name">
            <Field value={label} onInput={setLabel} label="Phone name" placeholder="Phone" onEnter={submit} />
          </Row>
          {hostVms.length > 0 && (
            <Row l="Sign in to T3 Code">
              <Seg label="Sign in to T3 Code" opts={['', ...hostVms.map(v => v.id)]} labels={vmLabels} value={activeVmId} onChange={setVmId} />
            </Row>
          )}
          {err && <div class="line badc">{err}</div>}
          <div class="bf">
            <span />
            <Btn sm onClick={close} disabled={busy}>Cancel</Btn>
            <Btn sm kind="pri" icon="phone" disabled={busy || !label.trim()} onClick={submit}>{busy ? 'Creating…' : 'Create link'}</Btn>
          </div>
        </div>
      )}
      {open && result && (
        <div class="blk phone-pair">
          <QrCode value={result.url} label={`Pairing QR code for ${result.label}`} />
          <div class="phone-pair-info">
            <div class="bh">
              <Icon n="phone" />
              <b>{result.label}</b>
              <Tag>{result.hostName}</Tag>
              {result.vmName && <Tag>{result.vmName} · T3 Code</Tag>}
            </div>
            <div class="d">
              {result.vmName
                ? 'Scan or open on your phone to pair vault approvals and sign in to T3 Code. Valid once for 10 min.'
                : 'Scan or open on your phone to pair vault approvals.'}
            </div>
            {result.note && <div class="warnc">{result.note}</div>}
            <code class="m sel brk phone-url">{result.url}</code>
            <div class="acts">
              <Btn sm kind="pri" icon="copy" onClick={() => { copy(result.url); toast('Pairing link copied'); }}>Copy link</Btn>
              <Btn sm onClick={close}>Done</Btn>
            </div>
          </div>
        </div>
      )}
      <Table
        cols={[{ h: 'Phone' }, { h: 'Host', cls: 'x' }, { h: 'Added', cls: 'x' }, { h: 'Seen' }, { h: '', cls: 'e' }]}
        rows={s.phoneApprovers.map(p => [
          p.label, p.hostName, p.added, p.seen,
          <Confirm key={`${p.hostId}:${p.id}`} label="Revoke" onYes={() => be.revokePhone(p.hostId, p.id)} />,
        ])}
      />
    </Sec>
  );
}

export function Devices() {
  const { s, be, go } = useApp();
  return (
    <Page>
      <Head title="Key vault" />
      <VaultTabs cur="devices" />
      <Sec title="Construct devices" right={<Btn sm icon="plus" onClick={() => { be.startPairing(); go({ page: 'pair' }); }}>Pair PC</Btn>}>
        <Table cols={[{ h: 'Device' }, { h: 'Kind', cls: 'x' }, { h: 'Added', cls: 'x' }, { h: 'Seen' }, { h: '', cls: 'e' }]}
          rows={s.devices.map(d => [d.name, d.kind, d.added, d.revoked ? '–' : d.seen,
            d.me ? <Tag>this</Tag> : d.revoked ? <Btn sm onClick={() => { be.openRevocation(d.id); go({ page: 'revoke', arg: d.id }); }}>Revoked</Btn>
              : <Confirm key={d.id} label="Revoke" onYes={() => { be.revokeDevice(d.id); go({ page: 'revoke', arg: d.id }); }} />])} />
      </Sec>
      <PhoneApprovers />
      {!na(s, 'vault') && s.vaultModes.length > 0 && <Sec title="Vault on each host">
        <Table cols={[{ h: 'Host' }, { h: 'Mode', cls: 'e' }]} rows={s.vaultModes.map(m => [m.hostName, m.problem ? <span class="badc">{m.problem}</span>
          : <Seg label={`Vault on ${m.hostName}`} opts={['available', 'locked'] as const} labels={{ available: 'Available', locked: 'Locked' }} value={m.mode ?? 'locked'} onChange={v => be.setVaultMode(m.hostId, v)} />])} />
      </Sec>}
    </Page>
  );
}

/** A solo host on this PC answers only this PC until LAN access is on; a second PC on the LAN needs it to pair. */
function LanAccess() {
  const { s, be } = useApp();
  const solo = s.hosts.filter(h => h.admin && h.lan !== undefined);
  if (!solo.length) return null;
  return (
    <Sec title="Allow other PCs on LAN">
      {solo.map(h => (
        <Row l={<>{h.name} <span class="d">{h.lan ? 'reachable on LAN' : 'this PC only'}</span></>}>
          <Switch on={!!h.lan} onChange={v => be.setLanAccess(h.id, v)} label={`LAN access to ${h.name}`} />
        </Row>
      ))}
    </Sec>
  );
}

const mmss = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

export function Pair() {
  const { s, be, go } = useApp();
  const p = s.pairing;
  const [code, setCode] = useState('');
  const back = () => { be.cancelPairing(); go({ page: 'devices' }); };
  return (
    <Page>
      <Head title="Pair another PC" back={back} />
      {!p && <div class="line"><Btn kind="pri" icon="plus" onClick={() => be.startPairing()}>Start</Btn></div>}
      {p?.state === 'code' && (
        <div class="line">Install Construct on the other PC, choose &ldquo;Pair with a device&rdquo;, and enter the code it shows.</div>
      )}
      {(p?.state === 'code' || p?.state === 'showing') && <LanAccess />}
      {p?.state === 'code' && (
        <div class="blk form narrow">
          <Field value={code} onInput={setCode} label="Code from the new device" placeholder="Code from the new device" mono wide onEnter={() => be.enterPairingCode(code)} />
          {p.problem && <span class="badc">{p.problem}</span>}
          <Btn kind="pri" icon="right" disabled={!code.trim()} onClick={() => be.enterPairingCode(code)}>Next</Btn>
        </div>
      )}
      {p?.state === 'showing' && (
        <>
          <div class="qrbox"><QrSquare seed={p.words.join('')} /><div class="words">{p.words.map(w => <span>{w}</span>)}</div></div>
          <div class="line narrow"><span class="grow">Scan it, or compare the words</span><b class="m fg">{mmss(p.expiresInS)}</b></div>
        </>
      )}
      {p?.state === 'confirm' && (
        <div class="blk warn narrow">
          <div class="bh"><Icon n="phone" /><b>{p.deviceName}</b></div>
          <div class="words row">{p.words.map(w => <span>{w}</span>)}</div>
          <div class="two"><Btn onClick={() => be.confirmPairing(false)}>No match</Btn><Btn kind="pri" onClick={() => be.confirmPairing(true)}>Pair</Btn></div>
        </div>
      )}
      {p?.state === 'done' && (
        <div class="blk narrow"><div class="bh"><Icon n="check" /><b>{p.deviceName} paired</b></div><Btn onClick={back}>Done</Btn></div>
      )}
    </Page>
  );
}

export function Revoke() {
  const { s, be, go, route } = useApp();
  const r = s.revocation && (!route.arg || s.revocation.deviceId === route.arg) ? s.revocation : null;
  const back = () => { be.closeRevocation(); go({ page: 'devices' }); };
  // Opened from a link or after a reload: the device's page reads what to rotate.
  useEffect(() => { if (!r && route.arg && s.devices.some(d => d.id === route.arg && d.revoked)) be.openRevocation(route.arg); }, [r, route.arg, s.devices]);
  if (!r) return <Page><Head title="Revoked" back={back} /></Page>;
  return (
    <Page>
      <Head title={r.deviceName} back={back} />
      <div class="blk bad"><div class="bh"><Icon n="check" /><b>Revoked</b><span>{r.hosts.filter(h => h.confirmed).length} of {r.hosts.length} hosts confirmed</span></div></div>
      <Sec title="Hosts">
        <Table cols={[{ h: 'Host' }, { h: 'State', cls: 'e' }]}
          rows={r.hosts.map(h => [h.name, h.confirmed ? <span class="okc">confirmed</span> : <span class="badc">serves it until it syncs</span>])} />
      </Sec>
      {!na(s, 'vault') && <Sec title="Rotate at their source">
        <Table cols={[{ h: 'Secret', cls: 'm' }, { h: 'Last used', cls: 'x' }, { h: '', cls: 'e' }]}
          rows={r.rotate.map(x => [x.secret, x.last, <Btn sm kind={x.done ? '' : 'pri'} icon={x.done ? 'check' : undefined} onClick={() => be.markRotated(x.secret)}>{x.done ? 'Rotated' : 'Mark rotated'}</Btn>])} />
      </Sec>}
    </Page>
  );
}

export function History() {
  const { s } = useApp();
  return (
    <Page>
      <Head title="Key vault" />
      <VaultTabs cur="history" />
      {s.problems.history && <div class="line badc">{s.problems.history}</div>}
      {na(s, 'vault') ? <NotYet /> : <Sec>
        <Table cols={[{ h: 'Time', cls: 'm' }, { h: 'By' }, { h: 'Secret', cls: 'm' }, { h: 'Event', cls: 'x' }]} rows={s.history.map(h => [h.at, h.vmName, h.secret, h.event])} />
      </Sec>}
    </Page>
  );
}
