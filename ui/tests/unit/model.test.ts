import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { sampleState } from '../../src/backend/sample';
import { activeJob, cmpVersion, healthy, mainAction, running, vmDot, vmUpdateTarget, vmWord, warnedJob } from '../../src/model/vm';
import { shortVersion, updateDue, updateParts, updatePlan } from '../../src/model/update';
import { convertRows } from '../../src/model/upgrade';
import { agentList, agentSwitches, applies, applyPatch, DEFAULT_AGENTS, hwChange, swapSize } from '../../src/model/settings';
import { formatRoute, parseRoute, section } from '../../src/model/route';
import { contrast, cssVars, SCHEME_ORDER, SCHEMES } from '../../src/model/tokens';
import type { Job } from '../../src/backend/types';
import { profileError } from '../../src/model/profile';
import { linkParts, lostSignIns, signedIn, signInState } from '../../src/model/signin';
import { filesByVm, nextAloneRequest } from '../../src/model/vault';
import { buildPhonePairingUrl, encodeQr } from '../../src/model/qr';

const job = (p: Partial<Job>): Job => ({ id: 'j', vmId: 'atlas', kind: 'reprovision', state: 'running', step: 's', stepIndex: 0, stepCount: 3, pct: 0, log: [], error: null, repair: null, ...p });

describe('a VM that does not run', () => {
  it('holds back what needs it running only when its engine says it is off', () => {
    const vm = sampleState().vms[0];
    expect(running({ ...vm, power: 'on' })).toBe(true);
    expect(running({ ...vm, power: 'off' })).toBe(false);
    expect(running({ ...vm, power: 'starting' })).toBe(false);
    // An external machine the engine cannot reach, a state it could not read: shown as off, not held back.
    expect(running({ ...vm, power: 'off', powerKnown: false })).toBe(true);
  });
});

describe('versions', () => {
  it('compares dotted numbers', () => {
    expect(cmpVersion('2.5.0', '2.4.9')).toBe(1);
    expect(cmpVersion('2.10.0', '2.9.0')).toBe(1);
    expect(cmpVersion('2.4', '2.4.0')).toBe(0);
    expect(cmpVersion('1.0.0', '1.0.1')).toBe(-1);
  });
});

describe('short versions', () => {
  it('cuts a build\'s commit to seven characters and names a channel that is not stable', () => {
    expect(shortVersion('1.0.0+355ea2f2f0ec5096d4bfe5b0ac620bec9403fb1c', 'nightly')).toBe('1.0.0 nightly · 355ea2f');
    expect(shortVersion('1.0.0+355ea2f2f0ec5096d4bfe5b0ac620bec9403fb1c', 'stable')).toBe('1.0.0 · 355ea2f');
    expect(shortVersion('1.0.0+355ea2f2f0ec')).toBe('1.0.0 · 355ea2f');
    expect(shortVersion('2.5.0', 'nightly')).toBe('2.5.0');
  });
});

describe('the convert step', () => {
  const it_ = (id: string, state: 'done' | 'running' | 'waiting' | 'skipped' | 'failed', count = '') => ({ id, name: id, state, count, pct: 0 });
  it('shows one row per group with n / total, at its first item, and keeps a failed item\'s own row', () => {
    const rows = convertRows([
      it_('channel', 'done'),
      it_('profile:a', 'done'), it_('profile:b', 'skipped'), it_('profile:c', 'running'), it_('profile:d', 'waiting'),
      it_('secret:x', 'waiting'), it_('secret:y', 'waiting'),
      it_('vm:atlas', 'waiting'),
    ]);
    expect(rows.map(r => [r.name, r.state, r.count])).toEqual([
      ['channel', 'done', ''], ['Profiles', 'running', '2 / 4'], ['Secrets', 'waiting', '0 / 2'], ['vm:atlas', 'waiting', ''],
    ]);
    const end = convertRows([it_('secret:x', 'done'), it_('secret:y', 'failed', 'refused')]);
    expect(end.map(r => [r.name, r.state, r.count])).toEqual([['Secrets', 'failed', '2 / 2'], ['secret:y', 'failed', 'refused']]);
    expect(convertRows([it_('profile:a', 'done'), it_('profile:b', 'done')])[0]).toMatchObject({ state: 'done', count: '2 / 2', pct: 100 });
  });
});

describe('VM state', () => {
  it('shows the job over the power state', () => {
    const s = sampleState();
    const vm = s.vms[0];
    expect(vmDot(vm, null)).toBe('on');
    expect(vmDot(vm, job({}))).toBe('busy');
    expect(vmDot(vm, job({ state: 'failed' }))).toBe('bad');
    expect(vmWord(vm, job({ kind: 'reinstall' }))).toBe('Reinstalling');
    expect(vmWord(vm, job({ state: 'failed', repair: { agent: 'a', state: 'working', messages: [], t3Thread: null, at: '14:02', auto: true } }))).toBe('Fixing');
    expect(vmWord(s.vms[1], null)).toBe('Off');
  });

  it('shows a job that succeeded with warnings until it is put away or another job runs', () => {
    const s = sampleState();
    s.jobs = [job({ state: 'done', warnings: ['Requesting project port forwards'] })];
    expect(activeJob(s, 'atlas')).toBeNull();
    expect(warnedJob(s, 'atlas')?.warnings).toEqual(['Requesting project port forwards']);
    s.jobs.push(job({ id: 'j2', state: 'done' }));
    expect(warnedJob(s, 'atlas')).toBeNull();
  });

  it('picks the newest running or failed job, never a finished one', () => {
    const s = sampleState();
    s.jobs = [job({ id: 'a', state: 'failed' }), job({ id: 'b', state: 'done' }), job({ id: 'c', vmId: 'pebble' })];
    expect(activeJob(s, 'atlas')?.id).toBe('a');
    s.jobs.push(job({ id: 'd', state: 'stopped' }));
    expect(activeJob(s, 'atlas')?.id).toBe('a');
    expect(activeJob(s, 'harbor')).toBeNull();
  });
});

describe('the Reprovision tile', () => {
  it('is Reprovision when calm, with the dot when a change waits', () => {
    const s = sampleState();
    expect(mainAction(s, s.vms[0])).toEqual({ kind: 'reprovision', waits: null });
    s.vms[0].changeWaits = 'webshop';
    expect(mainAction(s, s.vms[0])).toEqual({ kind: 'reprovision', waits: 'webshop' });
  });

  it('becomes Update when a release is out, which covers a waiting change', () => {
    const s = sampleState();
    s.release = '2.5.0';
    s.vms[0].changeWaits = 'webshop';
    expect(mainAction(s, s.vms[0])).toEqual({ kind: 'update', to: '2.5.0' });
  });

  it('follows the host: a host the user does not administer is not moved', () => {
    const s = sampleState();
    s.release = '2.5.0';
    const kiln = s.vms.find(v => v.id === 'kiln')!;   // on lab: nightly, not admin, already 2.6.0
    expect(vmUpdateTarget(s, kiln)).toBeNull();
    const lab = s.hosts.find(h => h.id === 'lab')!;
    lab.version = '2.7.0';
    expect(vmUpdateTarget(s, kiln)).toBe('2.7.0');   // its admin updated the host; the VM may follow
  });
});

describe('update everything', () => {
  it('lists this device, hosts and own VMs, and leaves foreign hosts alone', () => {
    const s = sampleState();
    expect(updateDue(s)).toBe(false);
    s.release = '2.5.0';
    const parts = updateParts(s);
    expect(parts[0]).toMatchObject({ name: 'Construct app', to: '2.5.0' });
    expect(parts.find(p => p.name === 'orchard')).toMatchObject({ to: '2.5.0', note: null });
    expect(parts.find(p => p.name === 'lab')).toMatchObject({ to: null, note: 'channel' });
    expect(parts.find(p => p.name === 'kiln')).toMatchObject({ to: null, note: 'channel' });
    expect(updatePlan(s)).toEqual(['Construct app', 'This PC', 'orchard', 'atlas', 'pebble', 'harbor']);
  });

  it('marks a same-channel host the user does not administer', () => {
    const s = sampleState();
    s.release = '2.5.0';
    const o = s.hosts.find(h => h.id === 'orchard')!;
    o.admin = false;
    expect(updateParts(s).find(p => p.name === 'orchard')).toMatchObject({ to: null, note: 'admin' });
    expect(updateParts(s).find(p => p.name === 'harbor')?.to).toBeNull();
  });
});

describe('settings', () => {
  it('classifies when a change applies', () => {
    expect(applies({ hw: { memGb: 32 } })).toBe('restart');
    expect(applies({ hw: { checkpoints: true } })).toBe('now');
    expect(applies({ idle: { afterMin: 15 } })).toBe('now');
    expect(applies({ services: { smb: true } })).toBe('reprovision');
    expect(applies({ swap: { sizeGb: '4' } })).toBe('reprovision');
    expect(applies({ disk: { diskGb: 240 }, services: { smb: true } })).toBe('reinstall');
    expect(applies({ agents: { antigravity: true } })).toBe('reprovision');
  });

  it('turns the engine\'s list of coding agents into one switch each and back, in one order', () => {
    expect(DEFAULT_AGENTS).toEqual(['claude-code', 'codex', 'opencode']);
    const on = agentSwitches(['antigravity', 'codex', 'vim']);
    expect(on).toEqual({ 'claude-code': false, codex: true, opencode: false, antigravity: true });
    expect(agentList(on)).toEqual(['codex', 'antigravity']);
    expect(agentList({ ...on, codex: false })).toEqual(['antigravity']);
  });

  it('describes a hardware change for the restart choice', () => {
    expect(hwChange({ memGb: 16, cpus: 8 }, { memGb: 32, cpus: 8 })).toBe('Memory 16 → 32 GB');
    expect(hwChange({ memGb: 16, cpus: 8 }, { memGb: 16, cpus: 4 })).toBe('vCPUs 8 → 4');
    expect(hwChange({ memGb: 16, cpus: 8 }, { memGb: 16, cpus: 8 })).toBe('');
  });

  it('takes a swap file size the guest takes, and nothing else', () => {
    expect(['auto', ' Auto ', '0', '8', '08', '128'].map(swapSize)).toEqual(['auto', 'auto', '0', '8', '8', '128']);
    expect(['', '129', '-1', '4.5', '4 GB', 'none'].map(swapSize)).toEqual([null, null, null, null, null, null]);
  });

  it('merges a patch without touching the original', () => {
    const s = sampleState().vms[0].settings;
    const n = applyPatch(s, { services: { smb: true } });
    expect(n.services.smb).toBe(true);
    expect(s.services.smb).toBe(false);
    expect(n.services.t3Web).toBe(true);
  });
});

describe('routes', () => {
  it('round-trips through the hash', () => {
    for (const r of [{ page: 'home' as const }, { page: 'project' as const, arg: 'web shop' }, { page: 'host' as const, arg: 'orchard', tab: 'users' }]) {
      expect(parseRoute(formatRoute(r))).toEqual(r);
    }
    expect(parseRoute('#/nonsense')).toEqual({ page: 'home' });
    expect(parseRoute('')).toEqual({ page: 'home' });
  });
  it('maps pages to sidebar entries', () => {
    expect(section('file')).toBe('projects');
    expect(section('pair')).toBe('vault');
    expect(section('host')).toBe('hosts');
  });
});

describe('tokens', () => {
  it('has every key in every scheme and mode', () => {
    const keys = Object.keys(SCHEMES.green.light).sort();
    for (const k of SCHEME_ORDER) for (const m of ['light', 'dark'] as const) {
      expect(Object.keys(SCHEMES[k][m]).sort()).toEqual(keys);
      expect(cssVars(k, m)['--font']).toContain('IBM Plex Sans');
    }
  });
  it('keeps text readable in every scheme', () => {
    for (const k of SCHEME_ORDER) for (const m of ['light', 'dark'] as const) {
      const t = SCHEMES[k][m];
      expect(contrast(t.fg, t.bg), `${k} ${m} fg`).toBeGreaterThan(7);
      expect(contrast(t.dim, t.pn), `${k} ${m} dim`).toBeGreaterThan(3);
      expect(contrast(t.prifg, t.pri), `${k} ${m} primary`).toBeGreaterThan(4.5);
      expect(contrast(t.warn, t.warnbg), `${k} ${m} warn`).toBeGreaterThan(4.5);
      expect(contrast(t.sidefg, t.side), `${k} ${m} sidebar`).toBeGreaterThan(7);
    }
  });
});

describe('profile shape', () => {
  it('accepts the sample profiles and names what is wrong', () => {
    for (const p of sampleState().projects) expect(profileError(p)).toBeNull();
    expect(profileError({ name: 'webshop' })).toMatch(/repos/);
    expect(profileError([])).toMatch(/object/);
    const p = structuredClone(sampleState().projects[0]);
    (p.forwards as unknown[]).push({ port: '80', label: 'x' });
    expect(profileError(p)).toMatch(/forwards/);
  });
});

describe('sign-in text', () => {
  it('splits the links out of a CLI\'s text and leaves sentence punctuation outside', () => {
    expect(linkParts("If the browser didn't open, visit: https://a.example/oauth?code=true&x=1\nPaste code here > ")).toEqual([
      { text: "If the browser didn't open, visit: " }, { url: 'https://a.example/oauth?code=true&x=1' }, { text: '\nPaste code here > ' },
    ]);
    expect(linkParts('Open https://b.example/device.')).toEqual([{ text: 'Open ' }, { url: 'https://b.example/device' }, { text: '.' }]);
    expect(linkParts('(see https://c.example/a_(b))')).toEqual([{ text: '(see ' }, { url: 'https://c.example/a_(b)' }, { text: ')' }]);
    expect(linkParts('no link, javascript:alert(1) or ftp://x')).toEqual([{ text: 'no link, javascript:alert(1) or ftp://x' }]);
    expect(linkParts('')).toEqual([]);
  });

  it('lists the lost sign-ins of every VM, oldest first, by the ids the sign-in takes', () => {
    const vms = sampleState().vms;
    expect(lostSignIns(vms)).toEqual([]);
    vms[1].agents.find(a => a.id === 'codex')!.lostAt = '2026-11-20T09:00:00Z';
    vms[0].agents.find(a => a.id === 'claude')!.lostAt = '2026-11-20T08:00:00Z';
    vms[0].agents.find(a => a.id === 't3')!.lostAt = '2026-11-20T07:00:00Z';
    expect(lostSignIns(vms).map(l => [l.vm.id, l.id.id])).toEqual([[vms[0].id, 'claude-code'], [vms[1].id, 'codex']]);
  });

  it('tells an agent the VM cannot report from one it has not reported yet', () => {
    const agents = [{ id: 'claude', signedIn: true }, { id: 'codex', signedIn: false }, { id: 'opencode', signedIn: null }];
    expect(['claude', 'codex', 'opencode', 'antigravity'].map(t => signInState(agents, t))).toEqual(['yes', 'no', 'unknown', 'unsaid']);
  });

  it('reads an agent\'s sign-in from the VM\'s report by its tool id', () => {
    const agents = [{ id: 'claude', signedIn: true }, { id: 'codex', signedIn: false }, { id: 'opencode', signedIn: null }];
    expect(['claude', 'codex', 'opencode', 'antigravity'].map(t => signedIn(agents, t))).toEqual([true, false, undefined, undefined]);
  });
});

describe('files that still hold a secret', () => {
  it('ask as one card per VM, in the order their first file came', () => {
    const f = (id: string, hostId: string, vmName: string) => ({ id, hostId, vmId: vmName, vmName, hostName: hostId, path: `/root/${id}`, secrets: ['db'], type: 'text' as const, size: 1 });
    const groups = filesByVm([f('1', 'pc', 'atlas'), f('2', 'lab', 'atlas'), f('3', 'pc', 'Atlas'), f('4', 'pc', 'pebble')]);
    expect(groups.map(g => g.map(x => x.id))).toEqual([['1', '3'], ['2'], ['4']]);
    expect(filesByVm([])).toEqual([]);
  });

  it('skips vault requests displayed elsewhere on the lone tray card', () => {
    const req = (id: string, displayedElsewhere = false) => ({ id, kind: 'lease' as const, secret: 'db', vmId: 'atlas', vmName: 'atlas', hostName: 'pc', reason: '', span: '', displayedElsewhere });
    expect(nextAloneRequest([req('e1/a1', true), req('e1/a2', false)], [])?.id).toBe('e1/a2');
    expect(nextAloneRequest([req('e1/a1', true)], [])).toBeUndefined();
    expect(nextAloneRequest([req('e1/a1', false), req('e1/a2', false)], ['v:e1/a1'])?.id).toBe('e1/a2');
  });
});

describe('phone pairing URL and QR encoder', () => {
  it('builds a combined vault + T3 Code pairing URL and drops same-origin next links', () => {
    const combined = buildPhonePairingUrl('https://vault.example:8444/', 'tok+1', 'https://t3.example:8443/pair#token=abc');
    expect(combined).toEqual({
      url: 'https://vault.example:8444/vault/pair#token=tok%2B1&next=https%3A%2F%2Ft3.example%3A8443%2Fpair%23token%3Dabc',
      sameOriginSkipped: false,
    });
    expect(buildPhonePairingUrl('https://vault.example:8444', 'tok1')).toEqual({
      url: 'https://vault.example:8444/vault/pair#token=tok1',
      sameOriginSkipped: false,
    });
    const sameOrigin = buildPhonePairingUrl('https://same.example:8444', 'tok1', 'https://same.example:8444/pair#token=abc');
    expect(sameOrigin).toEqual({
      url: 'https://same.example:8444/vault/pair#token=tok1',
      sameOriginSkipped: true,
    });
  });

  it('encodes short and long pairing URLs into valid QR symbols with finder, timing, and dark modules', () => {
    const small = encodeQr('hello');
    expect(small.size).toBe(21);
    const at = (m: ReturnType<typeof encodeQr>, r: number, c: number) => m.modules[r * m.size + c];
    // Top-left 7x7 finder corners and 3x3 center core are dark; separator ring is light.
    expect(at(small, 0, 0)).toBe(1);
    expect(at(small, 3, 3)).toBe(1);
    expect(at(small, 1, 1)).toBe(0);
    expect(at(small, 7, 7)).toBe(0);
    // Dark module at (4V + 9, 8) = (13, 8) for version 1.
    expect(at(small, small.size - 8, 8)).toBe(1);
    // Timing pattern alternates along row 6.
    expect([at(small, 6, 8), at(small, 6, 9), at(small, 6, 10)]).toEqual([1, 0, 1]);

    // Typical combined vault + T3 Code link (~240 bytes -> version 11+).
    const longUrl = 'https://t3haus.home.htl-sky.net:8444/vault/pair#token=' + 'A'.repeat(43)
      + '&next=' + encodeURIComponent('https://t3haus.home.htl-sky.net:8443/pair#token=' + 'B'.repeat(64));
    const big = encodeQr(longUrl);
    expect(big.size).toBeGreaterThanOrEqual(53);
    expect((big.size - 17) % 4).toBe(0);
    expect(at(big, big.size - 8, 8)).toBe(1);

    // Exact bit-for-bit reference digests verified against qrcodegen & python-qrcode.
    const digest = (text: string) => {
      const m = encodeQr(text);
      const bits = Array.from(m.modules, v => (v ? '1' : '0')).join('');
      return createHash('sha256').update(bits, 'ascii').digest('hex');
    };
    const pairingUrl =
      'https://host.example:7462/vault/pair?client=companion&v=2#token=Qm9vdHN0cmFwLXRva2VuLWZvci10aGUtdmF1bHQtMDE'
      + '&next=https%3A%2F%2Fhost.example%3A7462%2Fvault%2Fsession%3Fvm%3Ddev-01%26scope%3Dread%2Bwrite%26return%3D%252Fvault%252Fdone%23token%3Dc2Vzc2lvbi10b2tlbi1mb3ItdGhlLWNvbXBhbmlvbjI'
      + '&label=Construct%20Companion%20%28Windows%29%20%E2%80%93%20vault%20pairing';
    const filler = (n: number) => {
      const alpha = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789#&%=?/:.-_~';
      let out = '';
      for (let i = 0; i < n; i++) out += alpha[(i * 7 + Math.floor(i / 13)) % alpha.length];
      return out;
    };
    expect(digest(pairingUrl)).toBe('31511af1db642d2686267b761da1484dfd6b619b2be92c18e01fc38c94bebd9a');
    expect(digest('pässwörd ✓ '.repeat(10))).toBe('d8b9213f05e7dcf20cacc0bfcae565ffb0656dc7d2727af34b4ff9f4be97f8d1');
    expect(digest(filler(600))).toBe('38471329713d500c4349e9e12cf85c5c3b2e7cbe0d15ff79ade8ca323f4ebcf5');
    expect(digest(filler(2331))).toBe('fd90c54fa7f977ffdeec696ce9ea4c853dc39575d9301003b65a7fe536be49cd');
  });
});

describe('host health', () => {
  it('shows ok and a complete inventory as healthy, everything else as a problem', () => {
    expect(['ok', 'complete'].map(healthy)).toEqual([true, true]);
    expect(['unreachable', 'missing-root', 'incomplete', ''].map(healthy)).toEqual([false, false, false, false]);
  });
});
