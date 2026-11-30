import { expect, request, test, type Page } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:net';
import { mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/* The UI on the real API: the engine (constructd in fake mode, with a scripted guest so a provision job runs
   to its end) and two device agents, each serving the built bundle. One browser drives both: first-run setup
   on the first device after confirming the host's fingerprint, a VM created through the UI with its settings
   and provisioned by the engine alone, an agent signed in on the step after it and the ready screen, a setting changed and the dot on Reprovision, a reprovision to its end,
   a failed reprovision retried, the repair agent's switch turned off and its chat switched on on the host, a failed step
   repaired by the agent started from the UI in Construct's chat (output, one reply, fixed, the job run again), a secret added and revealed, the VM asking for it through the engine's guest
   routes and the card allowing it, the secret it gave back found in a file and redacted from the vault's card, a profile edited and saved, a reinstall to its end, a restore of the backup
   it left, then the second device paired. */

const ui = fileURLToPath(new URL('../..', import.meta.url));
const repo = join(ui, '..');
const ENGINE = join(ui, 'tests/e2e/engine-host/bin/Release/net10.0/EngineHost.dll');
const AGENT = join(repo, 'agent/src/construct-agent/bin/Release/net10.0/construct-agent.dll');

const children: ChildProcess[] = [];
const dirs: string[] = [];

function startEngine(): Promise<{ url: string; pin: string; token: string; dir: string }> {
  // Its stdin stays open: the host runs until the test closes it.
  const p = spawn('dotnet', [ENGINE], { stdio: ['pipe', 'pipe', 'pipe'] });
  children.push(p);
  return new Promise((resolve, reject) => {
    let out = '';
    p.stdout!.on('data', (b: Buffer) => {
      out += b.toString();
      const line = out.split('\n').find(l => l.startsWith('{"url"'));
      if (line) resolve(JSON.parse(line));
    });
    p.on('exit', code => reject(new Error(`engine host exited ${code}`)));
  });
}

async function startAgent(name: string): Promise<{ base: string; token: string }> {
  const dir = mkdtempSync(join(tmpdir(), `ui-e2e-${name}-`));
  dirs.push(dir);
  // The file protection, as in the agent's own tests: no keyring on a build machine.
  // BROWSER: a link the agent opens (xdg-open without a desktop) opens nothing on the build machine.
  const p = spawn('dotnet', [AGENT, 'run', '--data-dir', dir, '--ui', join(ui, 'dist')], { stdio: 'ignore', env: { ...process.env, DBUS_SESSION_BUS_ADDRESS: '', BROWSER: 'true' } });
  children.push(p);
  const file = join(dir, 'endpoint.json');
  for (let i = 0; i < 300 && !existsSync(file); i++) await new Promise(r => setTimeout(r, 100));
  const ep = JSON.parse(readFileSync(file, 'utf8')) as { port: number; token: string };
  return { base: `http://127.0.0.1:${ep.port}`, token: ep.token };
}

/** Opens the bundle the way `construct-agent open` does: the token in the fragment. */
async function open(page: Page, agent: { base: string; token: string }) {
  await page.goto(`${agent.base}/#agent-token=${agent.token}`);
  // The token leaves the address bar at once.
  await expect.poll(() => page.url()).not.toContain('agent-token');
}

/** The host's fingerprint, shown in place before the host is added, is the engine's; confirm it. */
async function confirmPin(page: Page, pin: string) {
  const box = page.getByRole('group', { name: 'Host fingerprint' });
  await expect(box).toBeVisible();
  expect((await box.locator('.fp').textContent())!.replace(/\s/g, '')).toBe(pin.toUpperCase());
  await box.getByRole('button', { name: 'It matches' }).click();
}

test.afterAll(() => {
  for (const c of children) { c.stdin?.end(); c.kill(); }
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

test('first run, a VM, a reprovision and a second device on the real API', async ({ browser }) => {
  const engine = await startEngine();
  const [a, b] = await Promise.all([startAgent('a'), startAgent('b')]);
  const pa = await browser.newPage();
  const errors: string[] = [];
  pa.on('pageerror', e => errors.push(e.message));

  // First run on the first device: a new account, the recovery code shown once.
  await open(pa, a);
  await expect(pa.getByRole('heading', { name: 'This device' })).toBeVisible();
  await pa.getByLabel('Host address').fill(engine.url);
  await pa.getByLabel('Device name').fill('laptop');
  await pa.getByLabel('Token').fill(engine.token);
  await pa.getByRole('button', { name: 'Continue' }).click();
  await confirmPin(pa, engine.pin);
  await expect(pa.getByRole('heading', { name: 'Recovery code' })).toBeVisible();
  const groups = await pa.locator('.codebox span').allTextContents();
  expect(groups.length).toBeGreaterThan(3);
  // The scripted guest enrols the account's backup key from the store, as a VM of this account would.
  writeFileSync(join(engine.dir, 'account'), (await pa.locator('.solo .rv .sel').textContent())!.trim());
  await pa.getByLabel('I stored it').check();
  await pa.getByRole('button', { name: 'Continue' }).click();

  // No VM yet: the create screen. The engine on loopback is this PC's.
  await expect(pa.getByRole('heading', { name: 'New VM' })).toBeVisible();
  await expect(pa.locator('.codebox')).toHaveCount(0);
  const sent: { method: string; url: string; body: string | null }[] = [];
  pa.on('request', r => { if (r.method() !== 'GET') sent.push({ method: r.method(), url: r.url(), body: r.postData() }); });
  await pa.getByLabel('Name').fill('alpha');
  // Claude Code, Codex and OpenCode are on; Antigravity is offered off.
  await expect(pa.getByRole('switch', { name: 'Antigravity' })).toHaveAttribute('aria-checked', 'false');
  await pa.getByRole('switch', { name: 'Antigravity' }).click();
  await pa.getByRole('button', { name: 'Create' }).click();

  // The create screen follows the job; one request created the VM with its settings and the engine provisions it.
  const admin = await request.newContext({ baseURL: engine.url, ignoreHTTPSErrors: true, extraHTTPHeaders: { Authorization: `Bearer ${engine.token}` } });
  await expect(pa.locator('.vtab', { hasText: 'alpha' })).toBeVisible();
  await expect(pa.getByRole('status')).toHaveText('Created alpha', { timeout: 90000 });
  await expect(pa.locator('.blk.job')).toHaveCount(0);

  // Then a sign-in step with the chosen agents, none required: the agent's own sign-in runs on the VM (the engine's
  // scripted guest in fake mode), its link and prompt show, a code goes to it, and the agent is signed in. The ports
  // its links return to are taken on this machine, so the device cannot forward them: the CLI's text and the paste
  // stay, and Codex starts again with its device code.
  const held = await Promise.all([45678, 1455].map(port => new Promise<Server | null>(resolve => {
    const server = createServer();
    server.once('error', () => resolve(null));
    server.listen(port, '127.0.0.1', () => resolve(server));
  })));
  await expect(pa.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  const step = pa.locator('.blk.form');
  for (const name of ['Claude Code', 'Codex', 'OpenCode', 'Antigravity']) await expect(step.locator('.r', { hasText: name })).toBeVisible();
  await step.locator('.r', { hasText: 'Claude Code' }).getByRole('button', { name: 'Sign in' }).click();
  const panel = pa.getByRole('group', { name: 'Sign in to Claude Code' });
  await expect(panel.getByRole('link', { name: 'https://sign-in.example/claude-code?state=fake' })).toBeVisible();
  await expect(panel).toContainText('Paste code here if prompted >');
  await panel.getByLabel('Reply to Claude Code').fill('code-from-the-browser');
  await panel.getByLabel('Reply to Claude Code').press('Enter');
  await expect(panel).toHaveCount(0);
  await expect(step.locator('.r', { hasText: 'Claude Code' })).toContainText('Signed in');
  const agents = (await (await admin.get('/api/v1/vms/alpha/agents')).json()) as { agents: { tool: string; signedIn: boolean | null }[] };
  expect(agents.agents.find(x => x.tool === 'claude')?.signedIn).toBe(true);
  // OpenCode with an OpenRouter key: one field, the key goes to OpenCode's prompt and shows nowhere.
  await step.locator('.r', { hasText: 'OpenCode' }).getByRole('button', { name: 'Sign in' }).click();
  const oc = pa.getByRole('group', { name: 'Sign in to OpenCode' });
  await oc.getByLabel('OpenRouter API key').fill('sk-or-v1-e2e-not-a-key');
  await oc.getByRole('button', { name: 'Sign in' }).click();
  await expect(step.locator('.r', { hasText: 'OpenCode' })).toContainText('Signed in');
  await expect(pa.locator('body')).not.toContainText('sk-or-v1-e2e-not-a-key');
  // Codex is left for later: its sign-in is cancelled.
  await step.locator('.r', { hasText: 'Codex' }).getByRole('button', { name: 'Sign in' }).click();
  await expect(pa.getByRole('group', { name: 'Sign in to Codex' })).toContainText('https://sign-in.example/codex');
  await pa.getByRole('group', { name: 'Sign in to Codex' }).getByRole('button', { name: 'Cancel' }).click();
  await expect(pa.getByRole('group', { name: 'Sign in to Codex' })).toHaveCount(0);
  await expect(step.locator('.r', { hasText: 'Codex' }).getByRole('button', { name: 'Sign in' })).toBeEnabled();
  for (const server of held) server?.close();
  await pa.getByRole('button', { name: 'Continue' }).click();

  // The ready screen: T3 Code, recommended, and VS Code.
  await expect(pa.getByRole('heading', { name: 'alpha is ready' })).toBeVisible();
  await expect(pa.getByRole('button', { name: /T3 Code/ })).toContainText('recommended');
  await expect(pa.getByRole('button', { name: 'VS Code' })).toBeVisible();
  await pa.goto(`${a.base}/#/home`);
  await expect(pa.locator('.vp h1')).toHaveText('alpha');
  const created = sent.filter(r => /\/api\/engines\/[^/]+\/vms$/.test(new URL(r.url).pathname));
  expect(created.length).toBe(1);
  expect(JSON.parse(created[0].body!)).toMatchObject({ name: 'alpha', desired: { projects: [], settings: {}, codingAgents: ['claude-code', 'codex', 'opencode', 'antigravity'] } });
  expect(sent.filter(r => /\/vms\/alpha\/jobs$/.test(new URL(r.url).pathname))).toEqual([]);
  const status = async () => (await (await admin.get('/api/v1/vms/alpha/provision-status')).json()) as { settingsChanged: boolean; applied: { jobId: string } | null };
  expect((await status()).applied).not.toBeNull();
  await expect(pa.locator('.vp2 .pip')).toHaveCount(0);

  // A setting changed on the Services tab is stored for the next reprovision; the dot shows on Reprovision.
  await pa.goto(`${a.base}/#/settings/svc`);
  await pa.getByRole('switch', { name: 'VS Code tunnel' }).click();
  await expect(pa.getByRole('status')).toHaveText('Saved, applies at the next reprovision');
  expect((await (await admin.get('/api/v1/vms/alpha/desired')).json()).desired.settings.vsCodeTunnel).toBe('true');
  expect((await status()).settingsChanged).toBe(true);
  // So is a coding agent switched off on the Agents tab.
  await pa.goto(`${a.base}/#/settings/agents`);
  await pa.getByRole('switch', { name: 'Codex' }).click();
  await expect(pa.getByRole('status')).toHaveText('Saved, applies at the next reprovision');
  // The same notice may still show from the save before: wait for the stored state.
  await expect.poll(async () => (await (await admin.get('/api/v1/vms/alpha/desired')).json()).desired.codingAgents).toEqual(['claude-code', 'opencode', 'antigravity']);
  // So is the swap file size on the Resources tab, next to what is stored already.
  await pa.goto(`${a.base}/#/settings`);
  await pa.getByRole('textbox', { name: 'Swap file' }).fill('4');
  await pa.getByRole('textbox', { name: 'Swap file' }).press('Enter');
  await expect.poll(async () => (await (await admin.get('/api/v1/vms/alpha/desired')).json()).desired.settings).toMatchObject({ swapSizeGb: '4', vsCodeTunnel: 'true' });
  await pa.goto(`${a.base}/#/home`);
  await expect(pa.locator('.vp2 .pip')).toHaveCount(1);

  // A reprovision started from the UI runs to its end and applies the change: the dot goes.
  await pa.getByRole('button', { name: 'Reprovision' }).click();
  await expect(pa.locator('.blk.job')).toBeVisible();
  await expect(pa.locator('.blk.job .bh b')).toHaveText('Reprovisioning');
  await expect(pa.getByRole('status')).toHaveText('Reprovisioned alpha', { timeout: 90000 });
  await expect(pa.locator('.blk.job')).toHaveCount(0);
  await expect(pa.locator('.ey')).toContainText('Running');
  await expect(pa.locator('.vp2 .pip')).toHaveCount(0);

  // A reprovision that fails shows its step; Retry goes through the engine's retry route and runs to its end.
  writeFileSync(join(engine.dir, 'fail-next'), '');
  await pa.getByRole('button', { name: 'Reprovision' }).click();
  await expect(pa.locator('.blk.bad.job .bh b')).toHaveText('Reprovision failed', { timeout: 90000 });
  const before = sent.length;
  await pa.locator('.blk.bad.job').getByRole('button', { name: 'Retry' }).click();
  await expect(pa.getByRole('status')).toHaveText('Reprovisioned alpha', { timeout: 90000 });
  await expect(pa.locator('.blk.job')).toHaveCount(0);
  expect(sent.slice(before).map(r => new URL(r.url).pathname).filter(p => p.includes('/jobs'))).toEqual([expect.stringMatching(/\/api\/engines\/[^/]+\/jobs\/[^/]+\/retry$/)]);

  // The host's repair agent starts by itself by default; the admin switches that off on the host's settings.
  await pa.goto(`${a.base}/#/hosts`);
  await pa.locator('tbody tr').first().click();
  await pa.getByRole('tab', { name: 'Configuration' }).click();
  const auto = pa.getByRole('switch', { name: 'Repair agent starts by itself' });
  await expect(auto).toHaveAttribute('aria-checked', 'true');
  await auto.click();
  await expect(pa.getByRole('status')).toHaveText('The repair agent starts when asked');
  await expect.poll(async () => (await (await admin.get('/api/v1/host/config')).json()).repair.auto).toBe(false);
  // By default the repair runs as a T3 Code thread in the VM; the chat in Construct is the option switched on here.
  const chatSwitch = pa.getByRole('switch', { name: 'Repair in Construct, not T3 Code' });
  await expect(chatSwitch).toHaveAttribute('aria-checked', 'false');
  await chatSwitch.click();
  await expect(pa.getByRole('status')).toHaveText('The repair runs in Construct\'s chat');
  await expect.poll(async () => (await (await admin.get('/api/v1/host/config')).json()).repair).toMatchObject({ auto: false, chat: true });

  // A provision step that fails: the agent is started from the failed job, its output shows, it takes one reply
  // while it waits, says it fixed the cause, and the engine runs the job again to its end.
  await pa.goto(`${a.base}/#/home`);
  writeFileSync(join(engine.dir, 'fail-step'), '');
  await pa.getByRole('button', { name: 'Reprovision' }).click();
  const failed = pa.locator('.blk.bad.job');
  await expect(failed.locator('.bh b').first()).toHaveText('Reprovision failed', { timeout: 90000 });
  await failed.getByRole('button', { name: 'Let an agent fix it' }).click();
  const chat = failed.getByLabel('Repair agent');
  await expect(chat.locator('.chat p.tool')).toContainText('Bash: tail -n 50');
  await expect(chat.locator('.chat p.agent').first()).toContainText('package mirror timed out');
  await chat.getByRole('textbox', { name: 'Reply' }).fill('retry it');
  await chat.getByRole('button', { name: 'Send' }).click();
  await expect(chat.locator('.chat p.user')).toHaveText('retry it');
  await expect(chat.getByRole('textbox', { name: 'Reply' })).toHaveCount(0);
  await expect(pa.locator('.blk.job .msg.okc')).toContainText('Fixed; the job runs again', { timeout: 60000 });
  await expect(pa.getByRole('status')).toHaveText('Reprovisioned alpha', { timeout: 90000 });
  await expect(pa.locator('.blk.job')).toHaveCount(0);
  const repair = (await (await admin.get('/api/v1/vms/alpha/repair')).json()) as { state: string; outcome: string; retryJobId: string | null; automatic: boolean };
  expect(repair).toMatchObject({ state: 'ended', outcome: 'fixed', automatic: false, startedHere: false });
  expect(repair.retryJobId).not.toBeNull();
  // It was asked for through this device's agent: read with the device's token, the repair started here.
  const local = await request.newContext({ baseURL: a.base, extraHTTPHeaders: { Authorization: `Bearer ${a.token}` } });
  const engineId = ((await (await local.get('/api/state')).json()) as { engines: { id: string }[] }).engines[0].id;
  expect((await (await local.get(`/api/engines/${encodeURIComponent(engineId)}/api/v1/vms/alpha/repair`)).json()).startedHere).toBe(true);

  // A secret added in the vault with a username, revealed, and edited in place.
  await pa.goto(`${a.base}/#/vault`);
  await pa.getByRole('button', { name: 'Add' }).click();
  await pa.getByLabel('Name', { exact: true }).fill('deploy-token');
  await pa.getByLabel('Note').fill('deploys');
  await pa.getByLabel('Username', { exact: true }).fill('deploy-bot');
  await pa.getByLabel('Value').fill('e2e-secret-value');
  await pa.getByRole('button', { name: 'Save' }).click();
  const line = pa.locator('tr', { hasText: 'deploy-token' });
  await expect(line).toBeVisible();
  await line.click();
  const row = pa.locator('tr.more-row');
  await expect(row.locator('.tg')).toHaveText('with username');
  await row.getByRole('button', { name: 'Show' }).click();
  await expect(row.locator('code.reveal-user')).toHaveText('deploy-bot');
  await expect(row.locator('code.reveal')).toHaveText('e2e-secret-value');
  await row.getByRole('button', { name: 'Hide' }).click();
  await expect(pa.getByText('e2e-secret-value')).toHaveCount(0);
  await expect(pa.getByText('deploy-bot')).toHaveCount(0);
  await row.getByRole('button', { name: 'Edit' }).click();
  await expect(row.getByLabel('Username of deploy-token')).toHaveValue('deploy-bot');
  await row.getByLabel('Username of deploy-token').fill('release-bot');
  await row.getByRole('button', { name: 'Save' }).click();
  await row.getByRole('button', { name: 'Show' }).click();
  await expect(row.locator('code.reveal-user')).toHaveText('release-bot');
  await expect(row.locator('code.reveal')).toHaveText('e2e-secret-value');
  await row.getByRole('button', { name: 'Hide' }).click();
  await expect(pa.getByText('release-bot')).toHaveCount(0);

  // The VM asks for it through the engine's guest route with its own token; the card names the VM and marks
  // the agent's words; Approve answers it and the VM's poll gets the answer.
  const issued = await admin.post('/api/v1/vms/alpha/token', { data: {} });
  expect(issued.status()).toBe(200);
  const vmToken = (await issued.json()).vmToken as string;
  writeFileSync(join(engine.dir, 'vm-token'), `alpha ${vmToken}`);
  const guest = await request.newContext({ baseURL: engine.url, ignoreHTTPSErrors: true, extraHTTPHeaders: { Authorization: `VmToken ${vmToken}` } });
  const asked = await guest.post('/api/v1/vms/alpha/vault/requests', {
    data: { v: 1, op: 'request', names: ['deploy-token'], deadline: Date.now() + 600000, source: 'root@alpha', reason: 'push the release' },
  });
  expect(asked.status()).toBe(202);
  const requestId = (await asked.json()).id as string;
  const card = pa.getByRole('alertdialog', { name: 'Vault request for deploy-token' });
  await expect(card).toBeVisible();
  await expect(card.locator('.bh span')).toContainText('alpha ·');
  await expect(card.locator('.msg .tg')).toHaveText('agent');
  await expect(card.locator('.msg .quote')).toHaveText('push the release');
  await card.getByRole('button', { name: 'Approve' }).click();
  await expect(card).toHaveCount(0);
  // While the engine still applies the answer the poll has no body yet.
  await expect.poll(async () => {
    const r = await guest.get(`/api/v1/vms/alpha/vault/requests/${requestId}?wait=0`);
    const text = await r.text();
    return text ? JSON.parse(text).status : `${r.status()} pending`;
  }).toBe('ok');

  // The VM gives the lease back; once its cleanup is due the VM scans its disk. The hit in an agent log is redacted
  // without asking; the one in a secrets file asks in the vault's card, and Redact reaches the VM on its next scrub.
  const b64 = (t: string) => Buffer.from(t).toString('base64');
  const text = (b: string) => Buffer.from(b, 'base64').toString();
  expect((await guest.post('/api/v1/vms/alpha/vault/requests', { data: { v: 1, op: 'release', names: ['deploy-token'] } })).status()).toBe(200);
  type ScrubJob = { id: string; step: string; files: { path: string; action: string; patterns: string[] }[] };
  const scrubs = async () => ((await (await guest.get('/api/v1/vms/alpha/vault/scrubs')).json()) as { jobs: ScrubJob[] }).jobs;
  let scan: ScrubJob | undefined;
  await expect.poll(async () => (scan = (await scrubs()).find(j => j.step === 'scan'))?.id ?? null, { timeout: 20000 }).not.toBeNull();
  const found = await guest.post(`/api/v1/vms/alpha/vault/scrubs/${scan!.id}`, {
    data: { step: 'scan', complete: true, hits: [
      { path: b64('/root/.claude/projects/-root/session.jsonl'), indexes: [0], size: 900, type: 'text' },
      { path: b64('/root/.secrets/deploy.json'), indexes: [0], size: 64, type: 'text' },
    ] },
  });
  expect(found.status()).toBe(204);
  const files = pa.getByRole('alertdialog', { name: 'Secrets in files on alpha' });
  await expect(files).toBeVisible();
  await expect(files.getByRole('group')).toHaveCount(1);
  const deploy = files.getByRole('group', { name: '/root/.secrets/deploy.json' });
  await expect(deploy).toContainText('deploy-token');
  await deploy.getByRole('button', { name: 'Redact' }).click();
  await expect(files).toHaveCount(0);
  const applied: { path: string; action: string; patterns: string[] }[] = [];
  await expect.poll(async () => {
    for (const j of await scrubs()) if (j.step === 'apply') applied.push(...j.files.map(f => ({ ...f, path: text(f.path), patterns: f.patterns.map(text) })));
    return applied.map(f => `${f.action} ${f.path}`).sort();
  }).toEqual(['redact /root/.claude/projects/-root/session.jsonl', 'redact /root/.secrets/deploy.json']);
  expect(applied.find(f => f.path === '/root/.secrets/deploy.json')!.patterns).toContain('e2e-secret-value');

  // Claude Code, signed in on the sign-in step, is reported signed out by the VM: a card like the vault's offers Sign
  // in on the overview; put away, it stays away.
  await pa.goto(`${a.base}/#/`);
  const lost = await guest.post('/api/v1/vms/alpha/usage', {
    data: { generatedAt: new Date().toISOString(), days: [], agents: [{ tool: 'claude', version: '1.0.0', signedIn: false }] },
  });
  expect(lost.status()).toBe(204);
  const lostCard = pa.getByRole('alertdialog', { name: 'alpha: Claude Code is signed out' });
  await expect(lostCard).toBeVisible();
  await expect(lostCard.getByRole('button', { name: 'Sign in' })).toBeVisible();
  await lostCard.getByRole('button', { name: 'Dismiss' }).click();
  await expect(lostCard).toHaveCount(0);
  await pa.reload();
  await expect(pa.getByRole('heading', { name: 'alpha' })).toBeVisible();
  await expect(lostCard).toHaveCount(0);

  // A profile added, its file edited and saved through the store's engine.
  await pa.goto(`${a.base}/#/projects`);
  await pa.getByRole('button', { name: 'Add' }).click();
  await pa.getByLabel('Project name').fill('webapp');
  await pa.locator('.line').getByRole('button', { name: 'Add' }).click();
  await pa.locator('tr', { hasText: 'webapp' }).click();
  await pa.getByRole('tab', { name: 'File' }).click();
  await pa.getByRole('button', { name: 'Edit' }).click();
  const editor = pa.getByLabel('Profile JSON');
  const doc = JSON.parse(await editor.inputValue());
  doc.provisionCommands = ['echo e2e-edited'];
  await editor.fill(JSON.stringify(doc, null, 2));
  await pa.getByRole('button', { name: 'Save' }).click();
  await expect(pa.getByRole('status')).toHaveText('Saved');
  await expect(pa.locator('pre.code')).toContainText('echo e2e-edited');
  await pa.reload();
  await expect(pa.locator('pre.code')).toContainText('echo e2e-edited');

  // A reinstall asked in place runs to its end against the fake driver: backup, delete, create, provision, restore.
  await pa.goto(`${a.base}/#/home`);
  await pa.getByRole('button', { name: 'Reinstall' }).click();
  await expect(pa.getByText('Wipe alpha?')).toBeVisible();
  await pa.locator('.blk.bad.job').getByRole('button', { name: 'Reinstall' }).click();
  await expect(pa.locator('.blk.job .bh b')).toHaveText('Reinstalling');
  await expect(pa.getByRole('status')).toHaveText('Reinstalled alpha', { timeout: 120000 });
  await expect(pa.locator('.blk.job')).toHaveCount(0);

  // The backup the reinstall left is restored from the Backups page after a confirm in place; the agent opens
  // its key with the account's key and the engine's restore job runs to its end.
  await pa.goto(`${a.base}/#/backups`);
  const backup = pa.locator('tr', { hasText: 'Before reinstall' }).first();
  await backup.getByRole('button', { name: 'Restore' }).click();
  await expect(backup.getByRole('button', { name: 'Cancel' })).toBeVisible();
  await backup.locator('.confirm').getByRole('button', { name: 'Restore' }).click();
  await expect(pa.getByRole('status')).toHaveText('Restored alpha', { timeout: 90000 });
  await admin.dispose();
  await guest.dispose();

  // The second device asks to join; the first approves it by the code it shows, after comparing the words.
  const pb = await browser.newPage();
  pb.on('pageerror', e => errors.push(e.message));
  await open(pb, b);
  await pb.getByRole('radio', { name: 'Pair with a device' }).click();
  await pb.getByLabel('Host address').fill(engine.url);
  await pb.getByLabel('Device name').fill('tablet');
  await pb.getByRole('button', { name: 'Continue' }).click();
  await confirmPin(pb, engine.pin);
  await expect(pb.getByRole('heading', { name: 'Pair with your other device' })).toBeVisible();
  const code = (await pb.locator('.wz code').textContent())!.trim();
  const words = await pb.locator('.words span').allTextContents();

  await pa.goto(`${a.base}/#/devices`);
  await pa.getByRole('button', { name: 'Pair PC' }).click();
  await pa.getByLabel('Code from the new device').fill(code);
  await pa.getByRole('button', { name: 'Next' }).click();
  await expect(pa.locator('.blk.warn b')).toHaveText('tablet');
  expect(await pa.locator('.blk.warn .words span').allTextContents()).toEqual(words);
  await pa.getByRole('button', { name: 'Pair', exact: true }).click();
  await expect(pa.getByText('tablet paired')).toBeVisible();

  // The second device is in: its first run closes and it sees the account's VM through its own enrolment.
  await expect(pb.getByRole('heading', { name: 'Pair with your other device' })).toHaveCount(0, { timeout: 60000 });
  await expect(pb.locator('.vtab', { hasText: 'alpha' })).toBeVisible({ timeout: 60000 });
  // The device list is read again on the next refresh; a reload reads it now (the token stays with the tab).
  await pa.getByRole('button', { name: 'Done' }).click();
  await pa.reload();
  await expect(pa.locator('table').getByText('tablet')).toBeVisible();
  await expect(pa.locator('table').getByText('laptop')).toBeVisible();

  expect(errors).toEqual([]);
});
