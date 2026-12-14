using System.Text.Json;
using System.Text.Json.Nodes;
using Construct.Agent.Device;
using Construct.Agent.Engines;
using Construct.Agent.Update;

namespace Construct.Agent.Upgrade;

/// <summary>Where the one-time upgrade stands, for the dialog (11.6).</summary>
/// <param name="Legacy">True when the old client's state is on this PC: the dialog shows the upgrade variant.</param>
/// <param name="Steps">The dialog's steps in order, each <c>todo</c>, <c>running</c>, <c>done</c>, <c>skipped</c> or <c>failed</c>; the engine step <c>restart</c> when Windows must restart to turn on Hyper-V.</param>
/// <param name="Found">What the converter will read (counts and names, never a value).</param>
/// <param name="Notes">What the last run says the user should know, until the user went on from them (<c>POST /api/upgrade/notes/read</c>); only to the account they were written for.</param>
/// <param name="OldHosts">Shared hosts that still run the old stack: this device stays signed in the old way there until their admin updates them.</param>
/// <param name="Progress">While the engine or the conversion step runs: how far it is, for its one bar (R2, R7).</param>
public sealed record UpgradeView(bool Legacy, string Stage, IReadOnlyList<UpgradeStep> Steps, UpgradeFound? Found, string? StoreEngine, string? LocalEngine,
    IReadOnlyList<UpgradeItem> Items, IReadOnlyList<string> Notes, IReadOnlyList<string> OldWriters, bool Running, string? Error, IReadOnlyList<string> OldHosts,
    StepProgress? Progress = null);

public sealed record UpgradeStep(string Id, string State, string? Message = null);

/// <summary>The old state the converter will copy.</summary>
/// <param name="StayOld">The remote VMs whose host runs the old Construct and does not move with this PC (R1), as far as the hosts told yet.</param>
public sealed record UpgradeFound(string? InstallFolder, IReadOnlyList<string> OtherInstallFolders, IReadOnlyList<string> LocalVms, IReadOnlyList<string> RemoteVms,
    IReadOnlyList<string> Hosts, IReadOnlyList<string> Profiles, int UnmergedChanges, bool Vault, int BackupKeys, bool Upstream, string Channel,
    IReadOnlyList<string> StayOld);

/// <summary><c>POST /api/upgrade/convert</c>: the previous install folder, when not the one found.</summary>
public sealed record ConvertRequest(string? From = null);

/// <summary>
/// The upgrade dialog's steps as agent routes (11.6, 13.2), in order: the engine (installed elevated where
/// this PC has a local VM; the shared hosts added with their pins and tokens, and the one that keeps the store
/// moved to the new version first when it still runs the old one), the recovery code (the
/// existing first-device setup, which takes the old vault key as <c>K</c>), the old writers closed, the
/// conversion. Each step can be repeated; the state is in <c>bridge.json</c>, whose <c>converted</c> stage
/// is written last by the converter.
/// </summary>
public sealed class UpgradeService
{
    private readonly DeviceAgent _agent;
    private readonly AgentOptions _options;
    private readonly IUpgradePlatform _platform;
    private readonly DeviceSettings _settings;
    private readonly IDeviceEngines _engines;
    private readonly LocalEngineSetup _setup;
    private readonly object _gate = new();
    private Task _work = Task.CompletedTask;
    private string? _running;
    private string? _error;
    private StepProgress? _convertProgress;
    private StepProgress? _hostProgress;
    private List<UpgradeItem> _live = [];
    private Task? _probe;
    private Task? _scripts;
    private readonly CancellationTokenSource _lifetime = new();
    private readonly Dictionary<string, bool> _staysOld = new(StringComparer.OrdinalIgnoreCase);

    /// <param name="setup">Sets up the engine on this PC; the first run uses the same.</param>
    public UpgradeService(DeviceAgent agent, AgentOptions options, IUpgradePlatform platform, DeviceSettings settings, IDeviceEngines engines, LocalEngineSetup setup)
    {
        _agent = agent;
        _options = options;
        _platform = platform;
        _settings = settings;
        _engines = engines;
        _setup = setup;
        Bridge = new BridgeFile(Path.Combine(options.DataDirectory, "bridge.json"));
        ReopenStaleConversion();
        ReopenOldStoreHost();
        // The first-device setup of an upgrade takes the old vault key as K (8.2, 13.1).
        agent.SetupVaultKey = SetupVaultKey;
    }

    public BridgeFile Bridge { get; }

    /// <summary>Tests replace the converter's knobs (a cut in the middle).</summary>
    public Func<string, Task>? BeforeItem { get; set; }

    /// <summary>The package the engine step installs; tests replace it (<see cref="LocalEngineSetup.Installer"/>).</summary>
    public Func<CancellationToken, Task<string>>? EngineInstaller
    {
        get => _setup.Installer;
        set => _setup.Installer = value;
    }

    /// <summary>Whether a host release is the new Construct (<see cref="AgentUpdater.ShipsAgentAsync"/>); without it no old host moves.</summary>
    public Func<string, string, CancellationToken, Task<bool>>? ShipsAgent { get; set; }

    /// <summary>How an old host's update is followed; tests make it quick.</summary>
    public TimeSpan OldHostPoll { get; set; } = TimeSpan.FromSeconds(5);

    /// <summary>How often the old client's key goes again to a VM on a moved host that was started and boots; tests make it quick.</summary>
    public TimeSpan StartedVmPoll { get; set; } = TimeSpan.FromSeconds(10);

    private OldHostUpdate OldHostUpdate(IDeviceEngines engines) =>
        new(engines, ShipsAgent ?? ((_, _, _) => Task.FromResult(false)), _options.Time) { PollInterval = OldHostPoll };

    /// <summary>The R1 probe of the old client's hosts, awaitable (tests).</summary>
    public Task Probe
    {
        get { lock (_gate) return _probe ?? Task.CompletedTask; }
    }

    /// <summary>The running step, awaitable.</summary>
    public Task Work
    {
        get { lock (_gate) return _work; }
    }

    private LegacyState? Legacy(string? from = null)
    {
        if (_platform.LocalAppData is not { } local) return null;
        var state = LegacyState.Open(local, from ?? Bridge.Read().From, _platform.Home, _platform.LegacyProtection);
        return state.Found ? state : null;
    }

    /// <summary>
    /// True while the one-time upgrade has started and is not finished: its dialog, not the normal screens, is what the
    /// windows show (cheap: reads bridge.json only).
    /// </summary>
    public bool InProgress => Bridge.Read() is { HasStarted: true } bridge && bridge.Stage is not (BridgeState.Converted or BridgeState.Fresh);

    /// <summary>
    /// True when this device was installed fresh on the new Construct rather than upgrading from an old client:
    /// either explicitly marked <see cref="BridgeState.Fresh"/> (by fresh setup or first registration), or already
    /// registered while <c>bridge.json</c> has never started an upgrade. In the real upgrade wizard the engine step
    /// writes <c>bridge.json</c> before the recovery step registers the device.
    /// </summary>
    private bool IsFreshInstall(BridgeState bridge) =>
        bridge.Stage == BridgeState.Fresh
        || (_agent.IsRegistered && !bridge.HasStarted);

    private byte[]? SetupVaultKey()
    {
        var bridge = Bridge.Read();
        if (bridge.Stage is BridgeState.Converted or BridgeState.Fresh || IsFreshInstall(bridge) || Legacy() is not { HasVault: true } legacy) return null;
        return legacy.ReadVault().Key;
    }

    /// <summary>
    /// A converter before this one could finish the move as converted with "host-vms:&lt;host&gt;" marked done right after
    /// asking a moved host to reprovision, which that host could not do. Such a move is open again (converting), so the
    /// dialog offers Move over once more and the converter redoes the host's VMs; it finishes it as converted itself.
    /// </summary>
    private void ReopenStaleConversion()
    {
        if (Bridge.Read() is { Stage: BridgeState.Converted } bridge && bridge.Done.Any(d => d.StartsWith("host-vms:", StringComparison.Ordinal)))
            Bridge.Update(b => b with { Stage = "converting" });
    }

    /// <summary>
    /// The first step before this one finished with the store on a shared host it noted as still on the old stack, so the
    /// recovery step's setup there could only fail ("The store answered 404"). Until this device has an account, that step is
    /// open again: Retry there moves the host first, or says why it cannot.
    /// </summary>
    private void ReopenOldStoreHost()
    {
        if (_agent.IsRegistered) return;
        var bridge = Bridge.Read();
        if (bridge.Engine is not ("done" or "skipped") || bridge.LocalEngine is not null || bridge.StoreEngine is not { } store) return;
        if (_agent.Engines().FirstOrDefault(e => e.Id == store) is not { } engine || !bridge.OldHosts.Contains(engine.Name)) return;
        Bridge.Update(b => b with { Engine = null, StoreEngine = null });
    }

    // ---- the view ----

    public UpgradeView View()
    {
        ReopenStaleConversion();
        ReopenOldStoreHost();
        var bridge = Bridge.Read();
        var fresh = IsFreshInstall(bridge);
        if (fresh && bridge.Stage != BridgeState.Fresh)
            bridge = Bridge.Update(b => b.HasStarted ? b : b with { Stage = BridgeState.Fresh });

        LegacyState? legacy = null;
        string? error;
        lock (_gate) error = _error;
        if (!fresh)
        {
            try { legacy = Legacy(); }
            catch (AgentFailure failure) { legacy = null; error ??= failure.Message; }
        }

        var writers = bridge.Stage is BridgeState.Converted or BridgeState.Fresh ? [] : OldWriters();
        var setup = _setup.View();
        var steps = new List<UpgradeStep>
        {
            bridge.Engine is "done" or "skipped" ? Step("engine", bridge.Engine)
                : setup.State == "restart" ? Step("engine", "restart", setup.Message) : Step("engine", "todo"),
            // Done only once the user confirmed the code was kept: until then the dialog shows it again, newly issued.
            Step("recovery", _agent.IsRegistered && !_agent.RecoveryUnconfirmed ? "done" : "todo"),
            Step("close", bridge.Stage == BridgeState.Converted ? "done" : writers.Count == 0 ? "done" : "todo", writers.Count == 0 ? null : string.Join(", ", writers) + " still open."),
            Step("convert", bridge.Stage == BridgeState.Converted ? "done" : bridge.Items.Any(i => i.State == "failed") ? "failed" : "todo"),
        };
        StepProgress? progress;
        IReadOnlyList<UpgradeItem> items;
        lock (_gate)
        {
            progress = _running switch { "engine" => _hostProgress ?? setup.Progress, "convert" => _convertProgress, _ => null };
            // While the conversion runs its rows as they are now, so a reload keeps them; after it, the run's own list.
            items = _running == "convert" ? [.. _live] : bridge.Items;
        }

        return new UpgradeView(legacy is not null, bridge.Stage, steps,
            legacy is null || bridge.Stage == BridgeState.Converted ? null : Found(legacy, probe: true),
            bridge.StoreEngine ?? _agent.StoreEngineId,
            bridge.LocalEngine, items, !bridge.NotesRead && bridge.NotesAccount is { } owner && owner == _agent.Account ? bridge.Notes : [], writers, _running is not null,
            error, bridge.OldHosts, progress);

        UpgradeStep Step(string id, string state, string? message = null) =>
            _running == id ? new UpgradeStep(id, "running") : new UpgradeStep(id, state, message);
    }

    private UpgradeFound Found(LegacyState legacy, bool probe)
    {
        var instances = legacy.Instances();
        var repo = RepoSummary(legacy.ConfigRepository, instances.Select(i => i.ConfigBranch).ToArray());
        var remote = instances.Where(i => !i.Local).ToArray();
        if (probe && remote.Length > 0) StartProbe(legacy);
        string[] stayOld;
        lock (_gate) stayOld = remote.Where(i => i.ServiceUrl is { } url && _staysOld.GetValueOrDefault(LegacyState.Slug(url))).Select(i => i.Name).ToArray();
        return new UpgradeFound(legacy.InstallFolder, legacy.OtherInstallFolders, instances.Where(i => i.Local).Select(i => i.Name).ToArray(),
            remote.Select(i => i.Name).ToArray(), legacy.Hosts().Select(h => h.Url).ToArray(),
            repo.Profiles, repo.Unmerged, legacy.HasVault, legacy.BackupKeyFiles().Count, repo.Upstream, legacy.Channel(), stayOld);
    }

    /// <summary>
    /// R1: asks each host of the old client once per agent run, in the background, whether its VMs stay on the old
    /// Construct: it runs the old stack (no <c>GET /engine</c>) and will not move with this PC (the user does not
    /// administer it, or it offers no new version). Through the host's old pin and token, before the engine step adds it.
    /// The dialog is told when the answers are in.
    /// </summary>
    private void StartProbe(LegacyState legacy)
    {
        lock (_gate)
        {
            if (_probe is not null) return;
            _probe = Task.Run(async () =>
            {
                foreach (var host in legacy.Hosts().Where(h => h.Pin is not null && h.HasToken))
                {
                    try
                    {
                        var token = legacy.HostToken(host);
                        if (token is null) continue;
                        // https only, as for any engine (it throws otherwise): over http:// the pin is never checked and the token would go out in the clear.
                        using var engine = new PinnedEngine(host.Url, host.Pin!, token);
                        bool old;
                        try
                        {
                            await engine.GetAsync("host", "engine", CancellationToken.None).ConfigureAwait(false);
                            old = false;
                        }
                        catch (AgentFailure failure) when (failure.Status == 404)
                        {
                            old = true;
                        }

                        var stays = old && await OldHostUpdate(engine).OfferAsync("host", CancellationToken.None).ConfigureAwait(false) is null;
                        lock (_gate) _staysOld[host.Slug] = stays;
                    }
                    catch (Exception ex) when (ex is AgentFailure or IOException or FormatException or System.Security.Cryptography.CryptographicException)
                    {
                        // Unreachable or unreadable: nothing is said about its VMs.
                    }
                }

                _agent.Events.Publish("upgrade");
            });
        }
    }

    private sealed record ConfigRepoSummary(string Key, IReadOnlyList<string> Profiles, int Unmerged, bool Upstream);

    private ConfigRepoSummary? _repoSummary;

    /// <summary>
    /// What the old config repository holds, read with git once per agent run and folder: the dialog asks for
    /// its view several times per step (the answer, the started and ended events, the reload after), and nothing
    /// writes the old repository while this agent holds the Companion's mutex. The converter reads it afresh.
    /// </summary>
    private ConfigRepoSummary RepoSummary(string folder, IReadOnlyList<string> branches)
    {
        var key = folder + "\n" + string.Join("\n", branches);
        lock (_gate)
            if (_repoSummary is { } cached && cached.Key == key) return cached;
        var repo = new LegacyConfigRepo(folder);
        var summary = repo.Exists
            ? new ConfigRepoSummary(key, repo.Profiles().Keys.ToArray(), repo.UnmergedChanges(branches).Count, repo.UpstreamFiles().Count > 0)
            : new ConfigRepoSummary(key, [], 0, false);
        lock (_gate) _repoSummary = summary;
        return summary;
    }

    // ---- step 1: the engine ----

    /// <summary>
    /// Starts the engine step: the solo engine where this PC has a local VM, and the shared hosts added for sign-in; without a
    /// local VM a shared host keeps the account's store, and one on the old Construct moves to the new version first.
    /// </summary>
    public UpgradeView StartEngine() => Start("engine", EngineAsync);

    private async Task EngineAsync(CancellationToken ct)
    {
        var legacy = Legacy() ?? throw new AgentFailure(409, "no-legacy", "No old Construct install was found on this PC.");
        var local = legacy.Instances().Any(i => i.Local);
        string? localEngine = Bridge.Read().LocalEngine;
        if (local && (localEngine is null || _agent.Engines().All(e => e.Id != localEngine)))
            localEngine = await _setup.RunAsync(legacy.BootstrapKey(), ct).ConfigureAwait(false);

        // The shared hosts are added for sign-in now; the converter enrols this device there.
        var hosts = new List<(string Id, LegacyHost Host)>();
        foreach (var host in legacy.Hosts().Where(h => h.Pin is not null))
        {
            var existing = _agent.EngineIdFor(host.Url) is { } knownId ? _agent.Engines().FirstOrDefault(e => e.Id == knownId) : null;
            if (existing is { } already && (already.Enrolled || already.SignedIn)) { hosts.Add((already.Id, host)); continue; }

            EngineView? added = null;
            if (host.HasToken)
            {
                var token = legacy.HostToken(host);
                added = await _agent.AddEngineAsync(host.Url, host.Pin!, null, token, ct).ConfigureAwait(false);
                if (token is null) continue;
            }
            else if (host.WindowsSignIn && _agent.HasWindowsSignIn)
            {
                try
                {
                    added = await _agent.AddEngineWithWindowsAsync(host.Url, host.Pin!, null, null, ct).ConfigureAwait(false);
                }
                catch (AgentFailure)
                {
                    // Offline or refused now: carry over the pinned address and let the converter retry or report it.
                    if (existing is null) await _agent.AddEngineAsync(host.Url, host.Pin!, null, null, ct).ConfigureAwait(false);
                    continue;
                }
            }
            else
            {
                if (existing is null) await _agent.AddEngineAsync(host.Url, host.Pin!, null, null, ct).ConfigureAwait(false);
                continue;
            }

            hosts.Add((added.Id, host));
            await MarkOldHostAsync(_agent, Bridge, added.Id, ct).ConfigureAwait(false);
        }

        var store = _agent.StoreEngineId ?? localEngine ?? await StoreHostAsync(hosts, ct).ConfigureAwait(false)
            ?? throw new AgentFailure(409, "no-engine", "No engine to keep the account's store: this PC has no local VM and no shared host with a stored sign-in.");
        Bridge.Update(b => b with { Engine = local ? "done" : "skipped", LocalEngine = localEngine, StoreEngine = store });
    }

    /// <summary>
    /// The shared host that keeps the account's store when this PC has no engine of its own: the first on the new Construct.
    /// Else the first on the old stack, which has no store: it moves to the new version now, through its own update, where
    /// the user administers it and it offers that version (as the converter moves the other old hosts), and is noted as moved
    /// so the converter does not move it again but reprovisions its VMs. Otherwise the step stops here, before anything is
    /// set up, and Retry asks again. Null when no host has a sign-in.
    /// </summary>
    private async Task<string?> StoreHostAsync(IReadOnlyList<(string Id, LegacyHost Host)> hosts, CancellationToken ct)
    {
        (string Id, LegacyHost Host)? old = null, unknown = null;
        foreach (var (id, host) in hosts)
        {
            switch (await MarkOldHostAsync(_agent, Bridge, id, ct).ConfigureAwait(false))
            {
                case false: return id;
                case true: old ??= (id, host); break;
                default: unknown ??= (id, host); break;
            }
        }

        // A host that did not tell which Construct it runs (offline, restarting) is no store yet: the step stays open.
        if (old is null && unknown is { } silent)
            throw new AgentFailure(409, "store-host-unreachable",
                $"{new Uri(silent.Host.Url).Host} could not be reached to check its version. Retry when it is online.");
        if (old is not { } move) return null;
        var name = new Uri(move.Host.Url).Host;
        var update = OldHostUpdate(_engines);
        if (await update.OfferAsync(move.Id, ct).ConfigureAwait(false) is not { } offer)
            throw new AgentFailure(409, "store-host-old",
                $"{name} still runs the old Construct; its admin has to update it to the new version first. Your old Companion keeps working until then.");

        string? problem;
        try
        {
            problem = await update.RunAsync(move.Id, offer, ct, (percent, word) =>
            {
                var next = new StepProgress(percent, $"{word} {name}");
                lock (_gate)
                {
                    if (_hostProgress == next) return;
                    _hostProgress = next;
                }

                _agent.Events.Publish("upgrade");
            }).ConfigureAwait(false);
        }
        finally
        {
            lock (_gate) _hostProgress = null;
        }

        if (problem is not null)
            throw new AgentFailure(409, "store-host-not-moved", $"{name} did not move to the new version: {problem}. Your old Companion keeps working until then; retry.");

        // The converter's row for this move (LegacyConverter.HostUpdateAsync), done: it runs the moved host's VM rows.
        var moved = "host-update:" + move.Host.Slug;
        Bridge.Update(b => b with { Done = b.Done.Contains(moved) ? b.Done : [.. b.Done, moved] });
        await MarkOldHostAsync(_agent, Bridge, move.Id, ct).ConfigureAwait(false);
        return move.Id;
    }

    /// <summary>Notes a shared host as still on the old stack, or no longer, as far as it told; the dialog names it before the conversion. What it told.</summary>
    internal static async Task<bool?> MarkOldHostAsync(DeviceAgent agent, BridgeFile bridge, string engineId, CancellationToken ct)
    {
        var old = await agent.RunsOldStackAsync(engineId, ct).ConfigureAwait(false);
        if (old is null || agent.Engines().FirstOrDefault(e => e.Id == engineId) is not { } engine) return old;
        bridge.Update(b => b with
        {
            OldHosts = old.Value ? (b.OldHosts.Contains(engine.Name) ? b.OldHosts : [.. b.OldHosts, engine.Name]) : b.OldHosts.Where(h => h != engine.Name).ToArray(),
        });
        return old;
    }

    /// <summary>
    /// Connects this device at a host that moved to the new stack after the conversion (Update, R5), as the converter would:
    /// with the vault mode the old client had there, else locked.
    /// </summary>
    public async Task ConnectHostAsync(string engineId, CancellationToken ct)
    {
        string? mode = null;
        try
        {
            if (Legacy() is { } legacy && _agent.Engines().FirstOrDefault(e => e.Id == engineId) is { } engine
                && legacy.Hosts().FirstOrDefault(h => LegacyState.Slug(h.Url) == LegacyState.Slug(engine.Url)) is { } host)
            {
                mode = host.VaultMode;
                // Moved now: the move's note that it was not goes.
                Bridge.Update(b => b.Noted(_agent.Account, LegacyConverter.HostNote(new Uri(host.Url).Host), null));
            }
        }
        catch (Exception ex) when (ex is AgentFailure or IOException or UriFormatException)
        {
        }

        await _agent.ConnectEngineAsync(engineId, mode ?? "locked", ct).ConfigureAwait(false);
        await MarkOldHostAsync(_agent, Bridge, engineId, ct).ConfigureAwait(false);
    }

    /// <summary>How often old entry scripts that could not be replaced are tried again.</summary>
    public TimeSpan ScriptsRetry { get; set; } = TimeSpan.FromMinutes(10);

    /// <summary>
    /// At the agent's start: an install moved over earlier gets the new entry scripts in its old install folder (R14),
    /// also when the move happened before this version replaced them, or a file was held then.
    /// </summary>
    public void Start()
    {
        var bridge = Bridge.Read();
        if (bridge.Stage == BridgeState.Converted) ProtectScripts();
        else if (bridge.Stage != BridgeState.Fresh && IsFreshInstall(bridge))
            Bridge.Update(b => b.HasStarted ? b : b with { Stage = BridgeState.Fresh });
    }

    /// <summary>
    /// Replaces the old entry scripts, and while any is left (a file Windows holds, a link) tries again every
    /// <see cref="ScriptsRetry"/>; the notes name what is left (<see cref="OldInstallScripts.Protect"/>).
    /// </summary>
    private void ProtectScripts()
    {
        lock (_gate)
        {
            if (_scripts is { IsCompleted: false }) return;
            _scripts = Task.Run(async () =>
            {
                while (!_lifetime.IsCancellationRequested)
                {
                    try
                    {
                        if (Legacy() is not { } legacy || OldInstallScripts.Protect(legacy, Bridge, _agent.Account)) return;
                    }
                    catch (Exception ex) when (ex is AgentFailure or IOException or UnauthorizedAccessException)
                    {
                    }

                    try { await Task.Delay(ScriptsRetry, _options.Time, _lifetime.Token).ConfigureAwait(false); }
                    catch (OperationCanceledException) { return; }
                }
            });
        }
    }

    /// <summary>The script replacement and its retries, awaitable (tests).</summary>
    public Task Scripts
    {
        get { lock (_gate) return _scripts ?? Task.CompletedTask; }
    }

    /// <summary>Ends the retries.</summary>
    public void Dispose() => _lifetime.Cancel();

    // ---- step 3: the old writers ----

    /// <summary>
    /// VS Code and the old Companion (the platform's view), and a lifecycle script of the old client still running:
    /// it holds <c>lifecycle-running.json</c> with its pid until it ends (<c>lib/AgentVm.LifecycleRun.ps1</c>).
    /// </summary>
    public IReadOnlyList<string> OldWriters()
    {
        var open = _platform.OldWriters().ToList();
        if (_platform.LocalAppData is { } local &&
            LegacyState.ReadObject(Path.Combine(local, "The-Construct", "lifecycle-running.json")) is { } run &&
            run["pid"] is JsonValue pid && pid.TryGetValue<int>(out var id) && Alive(id))
            open.Add("A Construct script (" + (run["action"]?.GetValue<string>() ?? "running") + ")");
        return open;

        static bool Alive(int id)
        {
            try { using var p = System.Diagnostics.Process.GetProcessById(id); return !p.HasExited; }
            catch (ArgumentException) { return false; }
            catch (InvalidOperationException) { return false; }
        }
    }

    // ---- step 4: the conversion ----

    /// <summary>Starts the conversion; refused while VS Code or the old Companion still runs, or before the recovery code is set.</summary>
    public UpgradeView StartConvert(ConvertRequest request)
    {
        if (!_agent.IsRegistered || _agent.RecoveryUnconfirmed) throw new AgentFailure(409, "not-registered", "Set up the recovery code first.");
        if (Bridge.Read().Stage != BridgeState.Converted && OldWriters() is { Count: > 0 } open)
            throw new AgentFailure(409, "writers-open", "Close these first: " + string.Join(", ", open) + ".");
        if (request.From is { Length: > 0 } from) Bridge.Update(b => b with { From = Path.GetFullPath(from) });
        return Start("convert", ConvertAsync);
    }

    /// <summary>The conversion itself (the CLI runs it in the foreground); true when <c>converted</c>.</summary>
    public async Task<bool> ConvertAsync(CancellationToken ct, Action<UpgradeItem>? progress = null)
    {
        var legacy = Legacy() ?? throw new AgentFailure(409, "no-legacy", "No old Construct install was found on this PC.");
        lock (_gate)
        {
            _convertProgress = null;
            _live = [];
        }

        var converter = new LegacyConverter(_agent, _engines, _settings, Bridge, _platform, item =>
        {
            lock (_gate)
            {
                var at = _live.FindIndex(i => i.Id == item.Id);
                if (at >= 0) _live[at] = item;
                else _live.Add(item);
            }

            progress?.Invoke(item);
            _agent.Events.Publish("upgrade", null, JsonSerializer.SerializeToNode(item, Http.AgentJson.Options));
        })
        {
            BeforeItem = BeforeItem, OldHosts = OldHostUpdate(_engines), StartedVmPoll = StartedVmPoll,
            Overall = p => { lock (_gate) _convertProgress = p; },
        };
        var converted = await converter.RunAsync(legacy, ct).ConfigureAwait(false);
        if (Bridge.Read() is { Stage: BridgeState.Converted, ScriptsLeft.Count: > 0 }) ProtectScripts();
        return converted;
    }

    private Task ConvertAsync(CancellationToken ct) => ConvertAsync(ct, null);

    /// <summary>The user went on from the notes the conversion left; they are not shown again.</summary>
    public UpgradeView ReadNotes()
    {
        if (Bridge.Read().Stage != BridgeState.Converted) throw new AgentFailure(409, "not-converted", "The conversion has not finished.");
        Bridge.Update(b => b with { NotesRead = true });
        _agent.Events.Publish("upgrade");
        return View();
    }

    // ---- plumbing ----

    private UpgradeView Start(string step, Func<CancellationToken, Task> work)
    {
        lock (_gate)
        {
            if (_running is not null) throw new AgentFailure(409, "upgrade-busy", $"The step '{_running}' is still running.");
            _running = step;
            _error = null;
            _work = Task.Run(async () =>
            {
                try
                {
                    await work(CancellationToken.None).ConfigureAwait(false);
                }
                catch (AgentFailure failure) when (failure.Code == "restart-needed")
                {
                    // Not an error: the engine step says so, with Restart now (LocalEngineSetup).
                }
                catch (AgentFailure failure)
                {
                    lock (_gate) _error = failure.Message;
                }
                catch (System.ComponentModel.Win32Exception ex)
                {
                    lock (_gate) _error = $"The step '{step}' failed (Windows error {ex.NativeErrorCode}: {OneLine(ex.Message)}); retry.";
                }
                catch (Exception ex) when (ex is HttpRequestException or IOException or JsonException or InvalidDataException or UnauthorizedAccessException or TaskCanceledException)
                {
                    lock (_gate) _error = $"The step '{step}' failed ({ex.GetType().Name}); retry.";
                }
                catch (Exception ex)
                {
                    // Anything else (InvalidOperationException, a bug): still shown, never a silent way back to Continue.
                    lock (_gate) _error = $"The step '{step}' failed ({ex.GetType().Name}: {OneLine(ex.Message)}); retry.";
                }
                finally
                {
                    lock (_gate) _running = null;
                    _agent.Events.Publish("upgrade");
                }
            });
        }

        _agent.Events.Publish("upgrade");
        return View();
    }

    private static string OneLine(string text) => text.Split('\n', 2)[0].Trim();
}
