using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Construct.Agent.Device;
using Construct.Agent.Events;
using Construct.Companion.Core.Abstractions;
using Constructd.Sync.Profiles;

namespace Construct.Agent.Profiles;

/// <summary>
/// An agent in a VM working on a conflict, or how that ended. <paramref name="State"/>: <c>running</c>, <c>resolved</c>,
/// <c>failed</c> (<paramref name="Message"/> says why; dispatch again or resolve by hand) or <c>skipped</c> (an agent in
/// that VM was already started on it).
/// </summary>
public sealed record ConflictDispatchStatus(string Id, string Profile, string Engine, string Vm, string State, string? Message,
    DateTimeOffset StartedAt, DateTimeOffset? FinishedAt, bool Automatic);

/// <summary><c>POST /api/profiles/conflicts/{id}/dispatch</c>: the VM to resolve in; the best running primary VM when omitted.</summary>
public sealed record DispatchConflictRequest(string? EngineId = null, string? VmName = null);

/// <summary>
/// Resolves a profile conflict with the agent installed in one of the user's running primary VMs, on any engine (one
/// outside the account's store included, whose VMs the store never reaches). The job claims the conflict in the VM with
/// <c>.state/conflicts/&lt;hex&gt;.started</c>, created atomically (<c>construct project conflicts --start</c> claims it the
/// same way), so the guest's heartbeat and this device never start two agents on one conflict. Over SSH the conflict
/// goes to <c>.state/conflicts/dispatch/&lt;hex&gt;-&lt;job&gt;.json</c>, out of the way of the guest's own conflict files,
/// and the VM's agent (<c>claude</c>, <c>codex</c> or <c>opencode</c>) runs on it with a prompt derived from
/// <c>config/profile-conflict-prompt.md</c>, writing its resolution to <c>&lt;hex&gt;-&lt;job&gt;.resolved.json</c> there.
/// This device checks that profile and resolves the conflict at the store's engine, then cleans up in the VM and syncs.
/// One job per conflict at a time, in the background; its status is kept for the UI (<see cref="Statuses"/>,
/// <c>profiles</c> events). New conflicts are dispatched automatically at most once each, counted once a job started
/// in a running VM that could be reached.
/// </summary>
public sealed partial class ProfileConflictDispatch : IAsyncDisposable
{
    /// <summary>The longest an agent in a VM may work on one conflict.</summary>
    public static readonly TimeSpan DefaultAgentTimeout = TimeSpan.FromMinutes(5);

    private static readonly TimeSpan ShortSsh = TimeSpan.FromSeconds(60);

    private readonly AgentProfileSync _sync;
    private readonly IDeviceEngines _engines;
    private readonly Func<IReadOnlyList<RunningVm>> _vms;
    private readonly Func<string, string, ISshTransport> _transport;
    private readonly VmProfileMemory _memory;
    private readonly TimeProvider _time;
    private readonly AgentEvents? _events;
    private readonly Dictionary<string, ConflictDispatchStatus> _statuses = new(StringComparer.Ordinal);
    private readonly List<Task> _jobs = [];
    private readonly CancellationTokenSource _stop = new();

    internal ProfileConflictDispatch(AgentProfileSync sync, IDeviceEngines engines, Func<IReadOnlyList<RunningVm>> vms, Func<string, string, ISshTransport> transport,
        VmProfileMemory memory, TimeProvider time, AgentEvents? events)
    {
        _sync = sync;
        _engines = engines;
        _vms = vms;
        _transport = transport;
        _memory = memory;
        _time = time;
        _events = events;
    }

    /// <summary>The longest an agent in a VM may work on one conflict (tests shorten it).</summary>
    public TimeSpan AgentTimeout { get; set; } = DefaultAgentTimeout;

    /// <summary>Whether a resolution is followed by a sync pass (write-back into the VMs, upstream refresh).</summary>
    public bool SyncAfterResolve { get; set; } = true;

    [GeneratedRegex("^conflict:[0-9a-f]{1,128}$")]
    private static partial Regex ConflictId();

    public IReadOnlyList<ConflictDispatchStatus> Statuses()
    {
        lock (_statuses) return _statuses.Values.OrderBy(s => s.StartedAt).ToArray();
    }

    /// <summary>Waits for every job started so far (tests, shutdown).</summary>
    public async Task IdleAsync()
    {
        Task[] jobs;
        lock (_statuses) jobs = _jobs.ToArray();
        await Task.WhenAll(jobs).ConfigureAwait(false);
    }

    /// <summary>
    /// Starts an agent on conflict <paramref name="id"/> in the given VM, or in the best running primary VM: one whose
    /// folder holds the profile, else one on the store's engine, else any. A job already running for it is answered as it is.
    /// </summary>
    public async Task<ConflictDispatchStatus> DispatchAsync(string id, string? engine, string? vm, bool automatic, CancellationToken ct)
    {
        if (!ConflictId().IsMatch(id)) throw new AgentFailure(400, "invalid-conflict", "A conflict id is conflict:<hex>.");
        if ((engine is null) != (vm is null)) throw new AgentFailure(400, "invalid-request", "Name both engineId and vmName, or neither.");
        var store = _sync.StoreEngine() ?? throw new AgentFailure(409, "no-store", "This device knows no engine that holds the account's store.");
        var conflict = (await _sync.OpenConflictsAsync(store.Id, ct).ConfigureAwait(false)).FirstOrDefault(c => c["id"]?.GetValue<string>() == id)
            ?? throw new AgentFailure(404, "no-conflict", "No open conflict with that id; it may have been resolved already.");
        var profile = conflict["profile"]?.GetValue<string>() ?? "";
        if (!VmProfileFolder.SafeName(profile)) throw new AgentFailure(502, "invalid-conflict", "The engine named no valid profile for this conflict.");

        var target = Pick(profile, store, engine, vm);
        ConflictDispatchStatus status;
        lock (_statuses)
        {
            if (_statuses.TryGetValue(id, out var current) && current.State == "running") return current;

            // Counted as dispatched only now that a running VM takes the job (released again if it cannot be reached).
            if (automatic && !_memory.MarkDispatched(id)) throw new AgentFailure(409, "already-dispatched", "This conflict was dispatched automatically before.");
            status = new ConflictDispatchStatus(id, profile, target.Engine, target.Vm, "running", null, _time.GetUtcNow(), null, automatic);
            _statuses[id] = status;
            _jobs.RemoveAll(j => j.IsCompleted);
            _jobs.Add(Task.Run(() => RunAsync(status, store.Id, conflict, _stop.Token)));
        }

        _events?.Publish("profiles", data: new JsonObject { ["conflict"] = id, ["state"] = "running" });
        return status;
    }

    /// <summary>
    /// Dispatches each open conflict not dispatched before, when a running primary VM is there to take it. A conflict
    /// counts as dispatched once a job started in a VM that could be reached; one that found no VM, or whose VM could not
    /// be reached, is tried again at the next pass.
    /// </summary>
    public async Task DispatchNewAsync(CancellationToken ct)
    {
        if (_sync.StoreEngine() is not { } store || _vms().Count == 0) return;
        foreach (var conflict in await _sync.OpenConflictsAsync(store.Id, ct).ConfigureAwait(false))
        {
            if (conflict["id"]?.GetValue<string>() is not { } id || !ConflictId().IsMatch(id) || _memory.Dispatched(id)) continue;
            lock (_statuses)
            {
                if (_statuses.TryGetValue(id, out var current) && current.State == "running") continue;
            }

            try { await DispatchAsync(id, null, null, automatic: true, ct).ConfigureAwait(false); }
            catch (AgentFailure) { }
        }
    }

    private RunningVm Pick(string profile, EngineView store, string? engine, string? vm)
    {
        var running = _vms();
        if (engine is not null && vm is not null)
        {
            return running.FirstOrDefault(v => v.Engine == engine && v.Vm == vm)
                ?? throw new AgentFailure(409, "no-running-vm", $"VM '{vm}' is not running or not reachable from this device.");
        }

        var holding = _memory.Holding(profile).ToHashSet(StringComparer.Ordinal);
        return running.OrderByDescending(v => holding.Contains(VmLinks.Key(v.Engine, v.Vm))).ThenByDescending(v => v.Engine == store.Id)
                .ThenBy(v => v.Engine, StringComparer.Ordinal).ThenBy(v => v.Vm, StringComparer.Ordinal).FirstOrDefault()
            ?? throw new AgentFailure(409, "no-running-vm", "No running primary VM is reachable to resolve this conflict in; start one, or resolve it by hand.");
    }

    private async Task RunAsync(ConflictDispatchStatus status, string store, JsonObject conflict, CancellationToken ct)
    {
        var hex = status.Id["conflict:".Length..];
        var job = hex + "-" + Guid.NewGuid().ToString("n")[..12];
        string state = "failed", message;
        var reached = false;
        ISshTransport? transport = null;
        try
        {
            transport = _transport(status.Engine, status.Vm);
            var script = RunScript(hex, job, conflict, Prompt(status.Id, status.Profile, job, conflict), status.Automatic, AgentTimeout);
            var result = await transport.RunRemoteScriptAsync(script, AgentTimeout + TimeSpan.FromMinutes(1), ct).ConfigureAwait(false);
            var lines = AgentProfileSync.Lines(result.Stdout).ToList();
            reached = lines.Any(l => l == "ALREADY" || l == "TIMEOUT" || l.StartsWith("RESOLVED\t", StringComparison.Ordinal)
                || (l.StartsWith("NORESOLVED\t", StringComparison.Ordinal) && int.TryParse(l["NORESOLVED\t".Length..], out _)));
            (state, message) = await FinishAsync(status, store, lines, result.Code, ct).ConfigureAwait(false);
        }
        catch (AgentFailure ex)
        {
            message = ex.Message;
        }
        catch (OperationCanceledException)
        {
            message = "The agent stopped before the conflict was resolved.";
        }
        catch (Exception ex) when (ex is IOException or InvalidOperationException or TimeoutException or System.ComponentModel.Win32Exception)
        {
            message = $"{status.Vm} could not be reached: {ex.Message}";
        }

        // The VM never ran the job: an automatic dispatch is tried again once a VM can be reached.
        if (status.Automatic && !reached) _memory.UnmarkDispatched(status.Id);

        if (transport is not null && state != "skipped")
        {
            try { await transport.RunRemoteScriptAsync(CleanupScript(job), ShortSsh, CancellationToken.None).ConfigureAwait(false); }
            catch (Exception ex) when (ex is not OutOfMemoryException) { }
        }

        lock (_statuses) _statuses[status.Id] = status with { State = state, Message = message, FinishedAt = _time.GetUtcNow() };
        _events?.Publish("profiles", data: new JsonObject { ["conflict"] = status.Id, ["state"] = state });
        if (state == "resolved")
        {
            _events?.Publish("upstream");
            if (SyncAfterResolve && !ct.IsCancellationRequested)
            {
                try { await _sync.SyncAsync(full: true, ct).ConfigureAwait(false); }
                catch (Exception ex) when (ex is AgentFailure or OperationCanceledException or HttpRequestException or IOException) { }
            }
        }
    }

    /// <summary>What the VM's script printed, checked and sent to the store's engine.</summary>
    private async Task<(string State, string Message)> FinishAsync(ConflictDispatchStatus status, string store, List<string> lines, int code, CancellationToken ct)
    {
        var vm = status.Vm;
        if (lines.Contains("ALREADY")) return ("skipped", $"An agent in {vm} was already started on this conflict.");
        if (lines.Contains("NOAGENT")) return ("failed", $"No agent (claude, codex or opencode) is installed in {vm}.");
        if (lines.Contains("TIMEOUT")) return ("failed", $"The agent in {vm} did not finish within {AgentTimeout.TotalMinutes.ToString("0.#", CultureInfo.InvariantCulture)} minutes.");
        if (lines.FirstOrDefault(l => l.StartsWith("NORESOLVED\t", StringComparison.Ordinal)) is { } none)
            return ("failed", $"The agent in {vm} wrote no resolution (exit {none["NORESOLVED\t".Length..]}).");
        if (lines.FirstOrDefault(l => l.StartsWith("RESOLVED\t", StringComparison.Ordinal)) is not { } resolved)
            return ("failed", code == 0 ? $"The conflict could not be handed to {vm}." : $"{vm} could not be reached (exit {code}).");

        JsonObject? profile;
        try { profile = AgentProfileSync.Parse(Convert.FromBase64String(resolved["RESOLVED\t".Length..])); }
        catch (FormatException) { profile = null; }
        if (profile is null) return ("failed", $"The agent in {vm} wrote no JSON object as its resolution.");
        if (ProfileRules.Text(profile["name"]) != status.Profile) return ("failed", $"The agent in {vm} wrote a profile named other than '{status.Profile}'.");
        if (ProfileRules.Validate(profile) is { Count: > 0 } problems)
            return ("failed", $"The agent in {vm} wrote an invalid profile: {string.Join("; ", problems.Take(3).Select(p => $"{p.Field}: {p.Message}"))}");

        JsonNode? answer;
        try
        {
            answer = await _engines.PostAsync(store, "profile-conflicts/" + Uri.EscapeDataString(status.Id) + "/resolve", new JsonObject { ["profile"] = profile }, ct)
                .ConfigureAwait(false);
        }
        catch (AgentFailure ex)
        {
            return ("failed", $"The store's engine did not take the resolution: {ex.Message}");
        }

        return answer?["status"]?.GetValue<string>() switch
        {
            "written" => ("resolved", $"Resolved by the agent in {vm}."),
            "closed" => ("resolved", "The conflict had already been resolved elsewhere."),
            "recomputed" => ("failed", $"The profile changed meanwhile; it is in conflict again ({answer["conflictId"]?.GetValue<string>()})."),
            var other => ("failed", $"The store's engine answered '{other}'."),
        };
    }

    /// <summary>
    /// The prompt, derived from <c>config/profile-conflict-prompt.md</c>: the agent writes its resolution to a file this
    /// device checks and sends, since the VM itself may be on an engine that cannot (E12). <c>@DIR@</c> is the VM's
    /// job's directory (<c>.state/conflicts/dispatch</c>), filled in by the script.
    /// </summary>
    internal static string Prompt(string id, string profile, string job, JsonObject conflict)
    {
        var fields = string.Join(", ", (conflict["fields"] as JsonArray ?? []).Select(f => f?.ToString() ?? ""));
        return $"""
            A Construct project profile is in conflict: two changes (from VMs, the user's device or an upstream config repo)
            touch the same part of the profile `{profile}`, and Construct could not merge them on its own. The user's device
            asked you to resolve it.

            Conflict: {id}
            Fields in conflict: {fields}
            Details: @DIR@/{job}.json

            The details file is JSON with `base` (what both sides started from; null when there was none), `ours` (one side's
            edit; null means it deleted the profile), `theirs` (the profile as it is now; null means it was deleted) and
            `merged` (every field that is not in conflict, already merged).

            Resolve it:

            1. Read the details file. Start from `merged` and decide only the fields listed above. Keep what both sides
               meant where you can: for a list, usually both sides' additions; for a value, the one that fits the project
               as it is now. Look at the project's repositories under /root/repos if that helps.
            2. Write the complete resolved profile as one JSON object to @DIR@/{job}.resolved.json. Its "name" stays
               "{profile}" and it uses only the profile fields (name, repos, sdks, mcp, hostPackages, provisionCommands,
               forwards, tests). Construct checks it and resolves the conflict with it; do not run
               `construct project resolve` yourself.
            3. Never drop repositories, setup commands or MCP servers without a clear reason. If you cannot tell which side
               is right, write no file: the user then resolves the conflict by hand.

            Do not edit any other file under /opt/construct/projects, and do not delete the profile to get rid of the conflict.
            """;
    }

    /// <summary>
    /// Claims the conflict in the VM, writes it there as job <paramref name="job"/>, runs its agent with a time limit and
    /// prints <c>RESOLVED\t&lt;base64&gt;</c>, <c>NORESOLVED\t&lt;exit&gt;</c>, <c>TIMEOUT</c>, <c>NOAGENT</c> or (automatic,
    /// an agent was already started on it in that VM) <c>ALREADY</c>. The claim, <c>&lt;hex&gt;.started</c>, is created
    /// with <c>noclobber</c>: of two automatic starts (this device, the guest's heartbeat) exactly one gets it. A dispatch
    /// the user asked for takes the conflict whether claimed or not.
    /// </summary>
    internal static string RunScript(string hex, string job, JsonObject conflict, string prompt, bool automatic, TimeSpan timeout)
    {
        if (!hex.All(Uri.IsHexDigit)) throw new ArgumentException("Not a conflict id.", nameof(hex));
        if (!job.All(c => Uri.IsHexDigit(c) || c == '-')) throw new ArgumentException("Not a job name.", nameof(job));
        var details = Convert.ToBase64String(Encoding.UTF8.GetBytes(conflict.ToJsonString(new JsonSerializerOptions { WriteIndented = true })));
        var text = Convert.ToBase64String(Encoding.UTF8.GetBytes(prompt));
        var seconds = Math.Max(1, (int)timeout.TotalSeconds);
        return $$"""
            set -u
            store="${CONSTRUCT_PROJECTS_STORE:-/opt/construct/projects}"
            dir="$store/.state/conflicts"
            jobs="$dir/dispatch"
            hex='{{hex}}'
            job='{{job}}'
            umask 077
            mkdir -p "$dir" "$jobs" && chmod 700 "$dir" "$jobs" || { printf 'NORESOLVED\tno-dir\n'; exit 0; }
            if [ '{{(automatic ? 1 : 0)}}' = 1 ]; then
              ( set -C; : > "$dir/$hex.started" ) 2>/dev/null || { printf 'ALREADY\n'; exit 0; }
            else
              : > "$dir/$hex.started"
            fi
            printf '%s' '{{details}}' | base64 -d > "$jobs/.$job.json.tmp" && mv -f "$jobs/.$job.json.tmp" "$jobs/$job.json" || { [ '{{(automatic ? 1 : 0)}}' = 1 ] && rm -f "$dir/$hex.started"; printf 'NORESOLVED\tno-write\n'; exit 0; }
            rm -f "$jobs/$job.resolved.json"
            prompt="$(printf '%s' '{{text}}' | base64 -d)"
            prompt="${prompt//@DIR@/$jobs}"
            PATH="$PATH:$HOME/.local/bin:$HOME/.opencode/bin:/usr/local/bin"
            if command -v claude >/dev/null 2>&1; then set -- env IS_SANDBOX=1 claude -p --permission-mode bypassPermissions "$prompt"
            elif command -v codex >/dev/null 2>&1; then set -- codex exec --dangerously-bypass-approvals-and-sandbox "$prompt"
            elif command -v opencode >/dev/null 2>&1; then set -- opencode run "$prompt"
            else [ '{{(automatic ? 1 : 0)}}' = 1 ] && rm -f "$dir/$hex.started"; printf 'NOAGENT\n'; exit 0; fi
            work="${WORKSPACE_ROOT:-/root/repos}"
            [ -d "$work" ] || work="${HOME:-/}"
            ( cd "$work" && timeout {{seconds}} "$@" ) < /dev/null > "$jobs/$job.log" 2>&1
            code=$?
            if [ -s "$jobs/$job.resolved.json" ]; then printf 'RESOLVED\t%s\n' "$(base64 < "$jobs/$job.resolved.json" | tr -d '\n')"
            elif [ "$code" = 124 ]; then printf 'TIMEOUT\n'
            else printf 'NORESOLVED\t%s\n' "$code"; fi
            """;
    }

    /// <summary>Removes the job's conflict and resolution from the VM (the agent's log and the claim stay).</summary>
    internal static string CleanupScript(string job) => job.All(c => Uri.IsHexDigit(c) || c == '-')
        ? $$"""
            set -u
            dir="${CONSTRUCT_PROJECTS_STORE:-/opt/construct/projects}/.state/conflicts/dispatch"
            rm -f "$dir/{{job}}.json" "$dir/{{job}}.resolved.json" "$dir/.{{job}}.json.tmp"
            """
        : throw new ArgumentException("Not a job name.", nameof(job));

    public async ValueTask DisposeAsync()
    {
        await _stop.CancelAsync().ConfigureAwait(false);
        try { await IdleAsync().ConfigureAwait(false); }
        catch (Exception ex) when (ex is OperationCanceledException or AgentFailure) { }
        _stop.Dispose();
    }
}
