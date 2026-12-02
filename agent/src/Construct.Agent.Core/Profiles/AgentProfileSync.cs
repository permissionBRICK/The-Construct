using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Construct.Agent.Device;
using Construct.Agent.Events;
using Construct.Companion.Core.Abstractions;
using Constructd.Sync.Profiles;

namespace Construct.Agent.Profiles;

/// <summary>One of the user's running primary VMs this device reaches over SSH.</summary>
public sealed record RunningVm(string Engine, string Vm);

/// <summary>
/// <c>POST /api/profiles/sync</c>: the VMs whose folders this device synced itself (on engines outside the account's store),
/// the profiles changed (written to the store or into a VM), the open conflicts afterwards and what did not work.
/// </summary>
public sealed record ProfileSyncSummary(int SyncedVms, int Updated, int Conflicts, IReadOnlyList<string> Errors);

/// <summary>
/// Profile sync driven by this device (docs/config-sync.md, "The new stack"). An engine that takes part in the account's
/// store syncs its own VMs (<c>ProfileSync</c> in the engine); on demand this device asks it for a pass at once
/// (<c>POST /api/v1/profiles/sync</c>). An engine outside the store (E12) holds no record key and refuses VM writes as
/// <c>not-participating</c>, so for its running primary VMs this device does what the engine would: it reads the VM's
/// projects folder over SSH, sends changed valid files and deletion markers to the store's engine with the revision in
/// their <c>.rev</c>, and writes newer store revisions back into the folder, guarded by the fingerprint it last saw so an
/// edit made meanwhile is kept and read at the next pass. A profile with an open conflict is left alone on both sides.
/// Runs every <see cref="Interval"/> and when asked; new open conflicts go to <see cref="ProfileConflictDispatch"/>.
/// </summary>
public sealed class AgentProfileSync : IAsyncDisposable
{
    /// <summary>How often the folders of VMs on engines outside the store are synced without being asked.</summary>
    public static readonly TimeSpan Interval = TimeSpan.FromMinutes(2);

    private static readonly TimeSpan FirstDelay = TimeSpan.FromSeconds(45);
    private static readonly TimeSpan SshTimeout = TimeSpan.FromSeconds(60);

    private readonly IDeviceEngines _engines;
    private readonly Func<IReadOnlyList<RunningVm>> _vms;
    private readonly Func<string, string, ISshTransport> _transport;
    private readonly Func<bool> _registered;
    private readonly Func<CancellationToken, Task>? _refreshUpstream;
    private readonly AgentEvents? _events;
    private readonly TimeProvider _time;
    private readonly SemaphoreSlim _gate = new(1, 1);
    private readonly CancellationTokenSource _stop = new();
    private Task? _loop;

    /// <param name="vms">The user's running primary VMs this device has a link to (<see cref="VmLinks"/>).</param>
    /// <param name="transport">The SSH transport of one of them (<see cref="VmLinks.Transport"/>).</param>
    /// <param name="refreshUpstream">Refreshes the linked upstream config repos, when there are any.</param>
    public AgentProfileSync(IDeviceEngines engines, Func<IReadOnlyList<RunningVm>> vms, Func<string, string, ISshTransport> transport, string dataDirectory,
        TimeProvider time, AgentEvents? events = null, Func<bool>? registered = null, Func<CancellationToken, Task>? refreshUpstream = null)
    {
        _engines = engines;
        _vms = vms;
        _transport = transport;
        _registered = registered ?? (() => true);
        _refreshUpstream = refreshUpstream;
        _events = events;
        _time = time;
        Memory = new VmProfileMemory(dataDirectory);
        Dispatch = new ProfileConflictDispatch(this, engines, vms, transport, Memory, time, events);
    }

    public VmProfileMemory Memory { get; }

    public ProfileConflictDispatch Dispatch { get; }

    /// <summary>Whether new open conflicts are dispatched to an agent in a running primary VM without being asked.</summary>
    public bool AutoDispatch { get; init; } = true;

    /// <summary>The engine that holds the account's store, as this device knows it.</summary>
    public EngineView? StoreEngine() => _engines.List().FirstOrDefault(e => e.Store);

    /// <summary>
    /// Whether an engine takes part in the account's store (as <c>DeviceAgent.TakesPart</c>): the store's engine, one that
    /// enrolled this device, or the store's engine under another address. Any other engine holds no record key (E12).
    /// </summary>
    public static bool TakesPart(EngineView engine, EngineView? store) =>
        engine.Store || engine.Enrolled || store?.EngineId is { } id && string.Equals(engine.EngineId, id, StringComparison.Ordinal);

    /// <summary>Syncs on the schedule from a short delay on, once this device is registered.</summary>
    public void Start() => _loop ??= Task.Run(async () =>
    {
        try
        {
            await Task.Delay(FirstDelay, _time, _stop.Token).ConfigureAwait(false);
            while (!_stop.IsCancellationRequested)
            {
                if (_registered())
                {
                    try { await SyncAsync(full: false, _stop.Token).ConfigureAwait(false); }
                    catch (Exception ex) when (ex is AgentFailure or HttpRequestException or IOException or JsonException or InvalidOperationException) { }
                }

                await Task.Delay(Interval, _time, _stop.Token).ConfigureAwait(false);
            }
        }
        catch (OperationCanceledException) { }
    });

    /// <summary>
    /// One pass. <paramref name="full"/> (the Sync button) also asks every engine that takes part in the store for a pass
    /// at once and refreshes the upstream config repos; the scheduled pass leaves those to their own loops. Passes never
    /// overlap: a second call waits for the first and then runs.
    /// </summary>
    public async Task<ProfileSyncSummary> SyncAsync(bool full, CancellationToken ct)
    {
        var store = StoreEngine() ?? throw new AgentFailure(409, "no-store", "This device knows no engine that holds the account's store.");
        var errors = new List<string>();
        int synced = 0, updated = 0, conflicts;
        await _gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            var engines = _engines.List();
            if (full)
            {
                foreach (var engine in engines.Where(e => TakesPart(e, store)))
                {
                    try { await _engines.PostAsync(engine.Id, "profiles/sync", null, ct).ConfigureAwait(false); }
                    catch (AgentFailure ex) when (ex.Code == "not-participating") { }
                    catch (AgentFailure ex) { errors.Add($"{engine.Name}: {ex.Message}"); }
                }

                if (_refreshUpstream is not null)
                {
                    try { await _refreshUpstream(ct).ConfigureAwait(false); }
                    catch (Exception ex) when (ex is AgentFailure or HttpRequestException or IOException or JsonException or InvalidOperationException)
                    {
                        errors.Add("Upstream config repos: " + ex.Message);
                    }
                }
            }

            var outside = engines.Where(e => !TakesPart(e, store)).Select(e => e.Id).ToHashSet(StringComparer.Ordinal);
            var vms = _vms().Where(v => outside.Contains(v.Engine)).ToList();
            var view = new StoreView(_engines, store.Id);
            if (vms.Count > 0) await view.LoadAsync(ct).ConfigureAwait(false);
            foreach (var vm in vms)
            {
                try
                {
                    updated += await SyncVmAsync(view, vm, errors, ct).ConfigureAwait(false);
                    synced++;
                }
                catch (AgentFailure ex)
                {
                    errors.Add($"{vm.Vm}: {ex.Message}");
                }
            }

            conflicts = (await OpenConflictsAsync(store.Id, ct).ConfigureAwait(false)).Count;
        }
        finally
        {
            _gate.Release();
        }

        _events?.Publish("profiles");
        if (AutoDispatch)
        {
            try { await Dispatch.DispatchNewAsync(ct).ConfigureAwait(false); }
            catch (AgentFailure ex) { errors.Add("Conflict dispatch: " + ex.Message); }
        }

        return new ProfileSyncSummary(synced, updated, conflicts, errors);
    }

    /// <summary>The open conflicts at the store's engine.</summary>
    internal async Task<IReadOnlyList<JsonObject>> OpenConflictsAsync(string store, CancellationToken ct) =>
        (await _engines.GetAsync(store, "profile-conflicts", ct).ConfigureAwait(false) as JsonArray ?? []).OfType<JsonObject>().ToList();

    // ---- one VM --------------------------------------------------------------------------------

    /// <summary>Syncs one VM's folder with the store; the number of profiles changed on either side.</summary>
    private async Task<int> SyncVmAsync(StoreView store, RunningVm vm, List<string> errors, CancellationToken ct)
    {
        var transport = _transport(vm.Engine, vm.Vm);
        var result = await transport.RunRemoteScriptAsync(VmProfileFolder.ReadScript, SshTimeout, ct).ConfigureAwait(false);
        if (result.Code != 0 || VmProfileFolder.ParseRead(Lines(result.Stdout)) is not { } read)
            throw new AgentFailure(502, "vm-unreadable", "Its projects folder could not be read.");

        var key = VmLinks.Key(vm.Engine, vm.Vm);
        var seen = Memory.Seen(key);
        var entries = read.Entries.ToDictionary(e => e.Name, StringComparer.Ordinal);
        var settled = new HashSet<string>(StringComparer.Ordinal); // the VM holds what this device knows of: the store may write it
        var handled = new HashSet<string>(StringComparer.Ordinal); // sent this pass: the answer is written, nothing else
        var writes = new List<VmProfileWrite>();
        var updated = 0;

        foreach (var entry in read.Entries)
        {
            if (store.Conflicted.Contains(entry.Name)) continue;
            seen.TryGetValue(entry.Name, out var known);
            if (known?.Fingerprint == entry.Fingerprint)
            {
                settled.Add(entry.Name);
                continue;
            }

            if (entry.File is { } file)
            {
                if (Parse(file) is not { } profile || ProfileRules.Validate(profile).Count > 0 || ProfileRules.Text(profile["name"]) != entry.Name)
                {
                    errors.Add($"{vm.Vm}: {entry.Name}.json is not a valid profile; it is skipped until it is.");
                    continue;
                }

                if (await store.GetAsync(entry.Name, ct).ConfigureAwait(false) is { } current && ProfileRules.Equivalent(profile, current.Profile))
                {
                    settled.Add(entry.Name);
                    continue;
                }

                var body = new JsonObject { ["profile"] = profile, ["baseRevision"] = entry.Revision };
                if (await SubmitAsync(store, vm, entry, HttpMethod.Put, "profiles/" + Uri.EscapeDataString(entry.Name), body, errors, ct).ConfigureAwait(false) is { } write)
                {
                    writes.Add(write);
                    updated++;
                }

                handled.Add(entry.Name);
                seen[entry.Name] = new SeenProfile(entry.Revision, entry.Fingerprint);
            }
            else if (entry.Marker)
            {
                // `construct project delete` could not reach the engine: the marker is the deletion.
                var path = "profiles/" + Uri.EscapeDataString(entry.Name) + (entry.Revision is { } r ? "?baseRevision=" + r : "");
                if (await store.GetAsync(entry.Name, ct).ConfigureAwait(false) is null)
                {
                    writes.Add(new VmProfileWrite(entry.Name, entry.Fingerprint, entry.Revision ?? 0, null));
                }
                else if (await SubmitAsync(store, vm, entry, HttpMethod.Delete, path, null, errors, ct).ConfigureAwait(false) is { } write)
                {
                    writes.Add(write);
                    updated++;
                }

                handled.Add(entry.Name);
                seen[entry.Name] = new SeenProfile(entry.Revision, entry.Fingerprint);
            }
            else
            {
                // Only a .rev left: the file is missing and is restored from the store.
                settled.Add(entry.Name);
            }
        }

        // The store's newer revisions, and profiles the VM does not have at all.
        foreach (var name in store.Names)
        {
            if (store.Conflicted.Contains(name) || handled.Contains(name)) continue;
            entries.TryGetValue(name, out var entry);
            if (entry is not null && !settled.Contains(name)) continue;
            if (await store.GetAsync(name, ct).ConfigureAwait(false) is not { } current) continue;
            var content = VmProfileFolder.Format(current.Profile);
            var wanted = VmProfileFolder.Fingerprint(current.Revision, content, false);
            if (entry?.Fingerprint == wanted)
            {
                seen[name] = new SeenProfile(current.Revision, wanted);
                continue;
            }

            writes.Add(new VmProfileWrite(name, entry?.Fingerprint ?? VmProfileFolder.Fingerprint(null, null, false), current.Revision, content));
        }

        // A profile deleted elsewhere: removed from the folder, only when the VM still holds what this device last saw there
        // and the store's engine says it is gone (an empty list is never taken as "everything deleted").
        if (store.Names.Count > 0)
        {
            foreach (var entry in read.Entries)
            {
                if (entry.File is null || !settled.Contains(entry.Name) || store.Names.Contains(entry.Name) || store.Conflicted.Contains(entry.Name)) continue;
                if (!seen.TryGetValue(entry.Name, out var known) || known.Fingerprint != entry.Fingerprint) continue;
                if (await store.GetAsync(entry.Name, ct).ConfigureAwait(false) is not null) continue;
                writes.Add(new VmProfileWrite(entry.Name, entry.Fingerprint, entry.Revision ?? 0, null));
            }
        }

        // Names the VM no longer has at all are forgotten, so a later file is compared with the store again.
        foreach (var name in seen.Keys.Where(n => !entries.ContainsKey(n) && !writes.Any(w => w.Name == n)).ToArray()) seen.Remove(name);

        if (writes.Count > 0)
        {
            var written = await transport.RunRemoteScriptAsync(VmProfileFolder.WriteScript(writes), SshTimeout, ct).ConfigureAwait(false);
            if (written.Code != 0 || VmProfileFolder.ParseWrite(Lines(written.Stdout)) is not { } done)
            {
                errors.Add($"{vm.Vm}: profiles could not be written into its folder; trying again at the next sync.");
            }
            else
            {
                foreach (var write in writes)
                {
                    if (!done.Done.TryGetValue(write.Name, out var fingerprint)) continue;
                    seen[write.Name] = new SeenProfile(write.Revision, fingerprint);
                    if (!handled.Contains(write.Name)) updated++;
                }
            }
        }

        Memory.SetSeen(key, seen);
        return updated;
    }

    /// <summary>
    /// A VM edit sent to the store's engine; the guarded write of its answer (null when there is nothing to write: a
    /// conflict, an edit queued at the engine, a refusal).
    /// </summary>
    private async Task<VmProfileWrite?> SubmitAsync(StoreView store, RunningVm vm, VmProfileEntry entry, HttpMethod method, string path, JsonObject? body,
        List<string> errors, CancellationToken ct)
    {
        JsonNode? answer;
        try
        {
            answer = await _engines.SendAsync(store.Id, method, path, body, ct).ConfigureAwait(false);
        }
        catch (AgentFailure ex)
        {
            errors.Add($"{vm.Vm}: {entry.Name} was not taken: {ex.Message}");
            return null;
        }

        store.Forget(entry.Name);
        var status = answer?["status"]?.GetValue<string>();
        if (status == "conflict")
        {
            store.Conflicted.Add(entry.Name);
            return null;
        }

        if (status != "written" || answer?["revision"] is not JsonValue revision || !revision.TryGetValue<long>(out var at)) return null;
        var file = answer["file"] is JsonValue f && f.TryGetValue<string>(out var text) ? Encoding.UTF8.GetBytes(text) : null;
        return new VmProfileWrite(entry.Name, entry.Fingerprint, at, file);
    }

    internal static IEnumerable<string> Lines(string output) => output.Split('\n').Select(l => l.TrimEnd('\r'));

    internal static JsonObject? Parse(byte[] file)
    {
        try { return JsonNode.Parse(file) as JsonObject; }
        catch (JsonException) { return null; }
    }

    public async ValueTask DisposeAsync()
    {
        await _stop.CancelAsync().ConfigureAwait(false);
        if (_loop is not null)
        {
            try { await _loop.ConfigureAwait(false); }
            catch (OperationCanceledException) { }
        }

        await Dispatch.DisposeAsync().ConfigureAwait(false);
        _stop.Dispose();
        _gate.Dispose();
    }

    /// <summary>The store's profiles and open conflicts for one pass, each profile read once.</summary>
    private sealed class StoreView(IDeviceEngines engines, string id)
    {
        private readonly Dictionary<string, (long Revision, JsonObject Profile)?> _profiles = new(StringComparer.Ordinal);

        public string Id { get; } = id;

        public HashSet<string> Names { get; } = new(StringComparer.Ordinal);

        public HashSet<string> Conflicted { get; } = new(StringComparer.Ordinal);

        public async Task LoadAsync(CancellationToken ct)
        {
            foreach (var item in (await engines.GetAsync(Id, "profiles", ct).ConfigureAwait(false) as JsonArray ?? []).OfType<JsonObject>())
                if (item["name"]?.GetValue<string>() is { } name && VmProfileFolder.SafeName(name)) Names.Add(name);
            foreach (var conflict in (await engines.GetAsync(Id, "profile-conflicts", ct).ConfigureAwait(false) as JsonArray ?? []).OfType<JsonObject>())
                if (conflict["profile"]?.GetValue<string>() is { } profile) Conflicted.Add(profile);
        }

        /// <summary>The profile as the store holds it now; null when it has none of that name.</summary>
        public async Task<(long Revision, JsonObject Profile)?> GetAsync(string name, CancellationToken ct)
        {
            if (_profiles.TryGetValue(name, out var cached)) return cached;
            (long, JsonObject)? found = null;
            try
            {
                var answer = await engines.GetAsync(Id, "profiles/" + Uri.EscapeDataString(name), ct).ConfigureAwait(false);
                if (answer?["revision"] is JsonValue r && r.TryGetValue<long>(out var revision) && answer["profile"] is JsonObject profile) found = (revision, profile);
            }
            catch (AgentFailure ex) when (ex.Status == 404) { }

            return _profiles[name] = found;
        }

        public void Forget(string name) => _profiles.Remove(name);
    }
}
