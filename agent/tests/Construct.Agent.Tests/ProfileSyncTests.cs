using System.Collections.Concurrent;
using System.Diagnostics;
using System.Net;
using System.Text;
using System.Text.Json.Nodes;
using Construct.Agent.Device;
using Construct.Agent.Profiles;
using Construct.Agent.Tests.Support;
using Construct.Companion.Core.Abstractions;
using Construct.Companion.Fakes;
using Constructd.Sync.Profiles;

namespace Construct.Agent.Tests;

/// <summary>
/// Profile sync this device drives: the folders of running primary VMs on an engine outside the account's store (E12)
/// synced with the store's engine over SSH (edits sent with their base, deletion markers, guarded write-back, conflicted
/// and invalid files left alone), and conflicts resolved by an agent in a VM (the resolution checked, sent to the store's
/// engine and cleaned up; failures kept for the UI; new conflicts dispatched automatically once).
/// </summary>
public sealed class ProfileSyncTests : IDisposable
{
    private const string Web = """{"name":"web","repos":[{"url":"https://example.test/web.git"}],"sdks":{"node":"20"}}""";
    private const string Db = """{"name":"db","sdks":{"python":"3.12"}}""";

    private readonly string _root = Path.Combine(Path.GetTempPath(), "profile-sync-" + Guid.NewGuid().ToString("n"));
    private readonly StoreEngines _engines = new();
    private readonly ConcurrentDictionary<string, FolderVm> _vms = new(StringComparer.Ordinal);

    public ProfileSyncTests() => Directory.CreateDirectory(_root);

    public void Dispose()
    {
        try { Directory.Delete(_root, true); }
        catch (IOException) { }
    }

    private FolderVm Vm(string engine, string name) => _vms.GetOrAdd(VmLinks.Key(engine, name), _ => new FolderVm(Path.Combine(_root, engine + "-" + name)));

    private AgentProfileSync Sync(bool auto = false, bool syncAfterResolve = false, string data = "agent")
    {
        var sync = new AgentProfileSync(_engines, () => _vms.Keys.Order(StringComparer.Ordinal).Select(k => new RunningVm(k.Split('/')[0], k.Split('/')[1])).ToArray(),
            (engine, vm) => _vms.TryGetValue(VmLinks.Key(engine, vm), out var folder) ? folder.Transport : throw new AgentFailure(409, "vm-not-running", "The VM is not running."),
            Path.Combine(_root, data), TimeProvider.System) { AutoDispatch = auto };
        sync.Dispatch.AgentTimeout = TimeSpan.FromSeconds(20);
        sync.Dispatch.SyncAfterResolve = syncAfterResolve;
        return sync;
    }

    // ---- cross-engine folder sync -----------------------------------------------------------------

    [Fact]
    public async Task A_VM_on_an_engine_outside_the_store_sends_its_edits_and_gets_the_stores_profiles()
    {
        var vm = Vm("remote", "lab-vm");
        _engines.Put("db", Db);
        vm.Write("web.json", Web);
        vm.Write("broken.json", "{ not json");
        vm.Write("misnamed.json", Web);
        await using var sync = Sync();

        var summary = await sync.SyncAsync(full: true, default);

        Assert.Equal(1, summary.SyncedVms);
        Assert.Equal(2, summary.Updated);
        Assert.Contains(summary.Errors, e => e.Contains("broken.json", StringComparison.Ordinal));
        Assert.Contains(summary.Errors, e => e.Contains("misnamed.json", StringComparison.Ordinal));
        // The store's engine was asked for its pass; the engine outside the store holds no replica and is not.
        Assert.Contains("store POST profiles/sync", _engines.Calls);
        Assert.DoesNotContain(_engines.Calls, c => c.StartsWith("remote ", StringComparison.Ordinal));

        // web went to the store without a base; the answer and db came back into the folder with their revisions.
        Assert.Equal("20", _engines.Profile("web")!["sdks"]!["node"]!.GetValue<string>());
        Assert.Equal(_engines.Revision("web"), vm.Rev("web"));
        Assert.Equal(_engines.Revision("db"), vm.Rev("db"));
        Assert.Equal("3.12", vm.Profile("db")!["sdks"]!["python"]!.GetValue<string>());
        Assert.Equal("{ not json", vm.Read("broken.json"));
        Assert.Null(_engines.Profile("broken"));

        // Nothing changed: a second pass sends and writes nothing.
        var calls = _engines.Calls.Count(c => c.Contains(" PUT ", StringComparison.Ordinal));
        var again = await sync.SyncAsync(full: false, default);
        Assert.Equal(0, again.Updated);
        Assert.Equal(calls, _engines.Calls.Count(c => c.Contains(" PUT ", StringComparison.Ordinal)));
        Assert.True(File.Exists(Path.Combine(_root, "agent", "vm-profiles.json")));
    }

    [Fact]
    public async Task An_edit_goes_with_its_base_and_a_newer_store_revision_is_written_back()
    {
        var vm = Vm("remote", "lab-vm");
        _engines.Put("web", Web);
        _engines.Put("db", Db);
        await using var sync = Sync();
        await sync.SyncAsync(full: false, default);
        var webRev = vm.Rev("web");
        Assert.NotNull(webRev);

        // An edit in the VM on the revision it holds, and a change of db elsewhere.
        vm.Write("web.json", Web.Replace("\"20\"", "\"22\""));
        _engines.Put("db", Db.Replace("3.12", "3.13"));
        await sync.SyncAsync(full: false, default);

        Assert.Equal(webRev, _engines.PutBases["web"]);
        Assert.Equal("22", _engines.Profile("web")!["sdks"]!["node"]!.GetValue<string>());
        Assert.Equal("3.13", vm.Profile("db")!["sdks"]!["python"]!.GetValue<string>());
        Assert.Equal(_engines.Revision("db"), vm.Rev("db"));
        Assert.Equal(_engines.Revision("web"), vm.Rev("web"));
    }

    [Fact]
    public async Task A_conflicted_profile_is_left_alone_on_both_sides()
    {
        var vm = Vm("remote", "lab-vm");
        _engines.Put("web", Web);
        await using var sync = Sync();
        await sync.SyncAsync(full: false, default);
        var held = vm.Rev("web");

        _engines.OpenConflict("web");
        vm.Write("web.json", Web.Replace("\"20\"", "\"18\""));
        _engines.Put("web", Web.Replace("\"20\"", "\"24\""));
        var summary = await sync.SyncAsync(full: false, default);

        Assert.Equal(1, summary.Conflicts);
        Assert.False(_engines.PutBases.ContainsKey("web"));
        Assert.Equal("18", vm.Profile("web")!["sdks"]!["node"]!.GetValue<string>());
        Assert.Equal(held, vm.Rev("web"));
        Assert.Equal("24", _engines.Profile("web")!["sdks"]!["node"]!.GetValue<string>());
    }

    [Fact]
    public async Task A_deletion_marker_deletes_at_the_store_and_is_cleared()
    {
        var vm = Vm("remote", "lab-vm");
        _engines.Put("web", Web);
        _engines.Put("db", Db);
        await using var sync = Sync();
        await sync.SyncAsync(full: false, default);
        var rev = vm.Rev("db");

        vm.Delete("db.json");
        vm.Write(".deleted/db", "");
        await sync.SyncAsync(full: false, default);

        Assert.Contains($"store DELETE profiles/db?baseRevision={rev}", _engines.Calls);
        Assert.Null(_engines.Profile("db"));
        Assert.False(vm.Exists(".deleted/db"));
        Assert.False(vm.Exists("db.json"));
        Assert.True(vm.Rev("db") > rev);

        // A profile deleted elsewhere leaves the folder too (never while the store lists none at all).
        _engines.Put("api", Web.Replace("\"web\"", "\"api\""));
        _engines.Remove("web");
        await sync.SyncAsync(full: false, default);
        Assert.False(vm.Exists("web.json"));
    }

    [Fact]
    public async Task An_edit_the_store_did_not_take_is_never_overwritten_and_is_sent_again()
    {
        var vm = Vm("remote", "lab-vm");
        _engines.Put("web", Web);
        await using var sync = Sync();
        await sync.SyncAsync(full: false, default);
        var webRev = vm.Rev("web");

        // The VM edits web while the store's engine cannot take it.
        vm.Write("web.json", Web.Replace("\"20\"", "\"22\""));
        _engines.Failing.Add("web");
        var first = await sync.SyncAsync(full: false, default);
        Assert.Contains(first.Errors, e => e.Contains("web was not taken", StringComparison.Ordinal));
        var second = await sync.SyncAsync(full: false, default);
        Assert.Contains(second.Errors, e => e.Contains("web was not taken", StringComparison.Ordinal));

        // Neither pass wrote the store's older content over the edit.
        Assert.Equal("22", vm.Profile("web")!["sdks"]!["node"]!.GetValue<string>());
        Assert.Equal(webRev, vm.Rev("web"));
        Assert.Equal("20", _engines.Profile("web")!["sdks"]!["node"]!.GetValue<string>());
        Assert.Equal(2, _engines.Calls.Count(c => c == "store PUT profiles/web"));

        // Once the engine takes edits again, the next pass sends it.
        _engines.Failing.Clear();
        await sync.SyncAsync(full: false, default);
        Assert.Equal("22", _engines.Profile("web")!["sdks"]!["node"]!.GetValue<string>());
        Assert.Equal(_engines.Revision("web"), vm.Rev("web"));
    }

    [Fact]
    public async Task A_deletion_the_store_did_not_take_keeps_its_marker_and_is_sent_again()
    {
        var vm = Vm("remote", "lab-vm");
        _engines.Put("web", Web);
        _engines.Put("db", Db);
        await using var sync = Sync();
        await sync.SyncAsync(full: false, default);
        var rev = vm.Rev("db");

        vm.Delete("db.json");
        vm.Write(".deleted/db", "");
        _engines.Failing.Add("db");
        await sync.SyncAsync(full: false, default);
        await sync.SyncAsync(full: false, default);

        // The marker stays and the file is not restored from the store.
        Assert.True(vm.Exists(".deleted/db"));
        Assert.False(vm.Exists("db.json"));
        Assert.NotNull(_engines.Profile("db"));
        Assert.Equal(2, _engines.Calls.Count(c => c == $"store DELETE profiles/db?baseRevision={rev}"));

        _engines.Failing.Clear();
        await sync.SyncAsync(full: false, default);
        Assert.Null(_engines.Profile("db"));
        Assert.False(vm.Exists(".deleted/db"));
        Assert.False(vm.Exists("db.json"));
    }

    [Fact]
    public async Task Deleting_the_last_profile_removes_it_from_the_folder()
    {
        var vm = Vm("remote", "lab-vm");
        _engines.Put("web", Web);
        await using var sync = Sync();
        await sync.SyncAsync(full: false, default);
        Assert.True(vm.Exists("web.json"));

        // The store lists no live profile at all, only web's tombstone: the deletion still reaches the VM.
        _engines.Remove("web");
        await sync.SyncAsync(full: false, default);
        Assert.False(vm.Exists("web.json"));
        Assert.Equal(_engines.Deleted("web"), vm.Rev("web"));
        Assert.DoesNotContain(_engines.Calls, c => c.Contains(" PUT ", StringComparison.Ordinal));

        // An engine that lists no tombstones: an empty list is never taken as "everything deleted".
        _engines.Put("db", Db);
        await sync.SyncAsync(full: false, default);
        _engines.NoTombstones = true;
        _engines.Remove("db");
        await sync.SyncAsync(full: false, default);
        Assert.True(vm.Exists("db.json"));
    }

    [Fact]
    public async Task A_fresh_device_finds_an_unchanged_file_of_a_profile_deleted_since_and_removes_it_without_a_conflict()
    {
        var vm = Vm("remote", "lab-vm");
        _engines.Put("web", Web);
        _engines.Put("db", Db);
        await using (var first = Sync())
            await first.SyncAsync(full: false, default);
        var rev = vm.Rev("web");

        // Deleted elsewhere; this device starts without memory of the VM (a new device, or its data lost).
        _engines.Remove("web");
        await using var fresh = Sync(data: "fresh");
        var summary = await fresh.SyncAsync(full: false, default);

        Assert.Equal(rev, _engines.PutBases["web"]);
        Assert.Empty(_engines.Conflicts);
        Assert.Equal(0, summary.Conflicts);
        Assert.False(vm.Exists("web.json"));
        Assert.Equal(_engines.Deleted("web"), vm.Rev("web"));
        Assert.True(vm.Exists("db.json"));
    }

    [Fact]
    public async Task A_missing_file_is_restored_and_an_edit_made_during_the_write_is_kept()
    {
        var vm = Vm("remote", "lab-vm");
        _engines.Put("web", Web);
        await using var sync = Sync();
        await sync.SyncAsync(full: false, default);

        vm.Delete("web.json");
        await sync.SyncAsync(full: false, default);
        Assert.Equal("20", vm.Profile("web")!["sdks"]!["node"]!.GetValue<string>());

        // The store moves on while the VM's agent edits the file between this device's read and its write.
        _engines.Put("web", Web.Replace("\"20\"", "\"24\""));
        vm.BeforeWrite = () => vm.Write("web.json", Web.Replace("\"20\"", "\"16\""));
        await sync.SyncAsync(full: false, default);
        Assert.Equal("16", vm.Profile("web")!["sdks"]!["node"]!.GetValue<string>());

        // The next pass reads that edit and sends it.
        vm.BeforeWrite = null;
        await sync.SyncAsync(full: false, default);
        Assert.True(_engines.PutBases.ContainsKey("web"));
    }

    [Fact]
    public async Task VMs_on_engines_in_the_store_are_left_to_their_engine()
    {
        var vm = Vm("store", "home-vm");
        vm.Write("web.json", Web);
        await using var sync = Sync();
        var summary = await sync.SyncAsync(full: true, default);
        Assert.Equal(0, summary.SyncedVms);
        Assert.Empty(vm.Transport.Scripts);
        Assert.Null(_engines.Profile("web"));
    }

    // ---- conflicts resolved by an agent in a VM ----------------------------------------------------

    [Fact]
    public async Task An_agent_in_an_E12_VM_resolves_a_conflict_the_device_checks_and_sends()
    {
        var vm = Vm("remote", "lab-vm");
        _engines.Put("web", Web);
        var id = _engines.OpenConflict("web");
        vm.Agent = path => File.WriteAllText(path, Web.Replace("\"20\"", "\"26\""));
        await using var sync = Sync(syncAfterResolve: true);

        var started = await sync.Dispatch.DispatchAsync(id, null, null, automatic: false, default);
        Assert.Equal("running", started.State);
        Assert.Equal("lab-vm", started.Vm);
        await sync.Dispatch.IdleAsync();

        var status = Assert.Single(sync.Dispatch.Statuses());
        Assert.Equal("resolved", status.State);
        Assert.Equal("26", _engines.Profile("web")!["sdks"]!["node"]!.GetValue<string>());
        Assert.Empty(_engines.Conflicts);
        Assert.Contains($"store POST profile-conflicts/{Uri.EscapeDataString(id)}/resolve", _engines.Calls);

        // The agent read the conflict where the prompt said; both files are gone from the VM afterwards.
        Assert.Contains("\"theirs\"", vm.AgentSaw);
        var hex = id["conflict:".Length..];
        Assert.Contains("/.state/conflicts/dispatch/" + hex + "-", vm.AgentPath);
        Assert.Empty(vm.Files(".state/conflicts/dispatch", "*.json"));
        Assert.True(vm.Exists($".state/conflicts/{hex}.started"));
        Assert.Equal("700", vm.Mode(".state/conflicts"));
        Assert.Equal("700", vm.Mode(".state/conflicts/dispatch"));

        // The resolution was synced at once: the store's engine had its pass and the VM holds the resolved profile.
        Assert.Contains("store POST profiles/sync", _engines.Calls);
        Assert.Equal("26", vm.Profile("web")!["sdks"]!["node"]!.GetValue<string>());
        Assert.Equal(_engines.Revision("web"), vm.Rev("web"));
    }

    [Theory]
    [InlineData("""{"name":"web","bogus":1}""", "invalid profile")]
    [InlineData("""{"name":"other"}""", "named other than")]
    [InlineData("not json", "no JSON object")]
    [InlineData(null, "wrote no resolution")]
    public async Task A_resolution_that_is_missing_or_invalid_fails_and_is_cleaned_up(string? written, string reason)
    {
        var vm = Vm("remote", "lab-vm");
        _engines.Put("web", Web);
        var id = _engines.OpenConflict("web");
        vm.Agent = path => { if (written is not null) File.WriteAllText(path, written); };
        await using var sync = Sync();

        await sync.Dispatch.DispatchAsync(id, "remote", "lab-vm", automatic: false, default);
        await sync.Dispatch.IdleAsync();

        var status = Assert.Single(sync.Dispatch.Statuses());
        Assert.Equal("failed", status.State);
        Assert.Contains(reason, status.Message, StringComparison.Ordinal);
        Assert.Single(_engines.Conflicts);
        Assert.DoesNotContain(_engines.Calls, c => c.Contains("/resolve", StringComparison.Ordinal));
        Assert.Empty(vm.Files(".state/conflicts/dispatch", "*.json"));
    }

    [Fact]
    public async Task Dispatch_needs_a_valid_open_conflict_and_a_running_VM()
    {
        _engines.Put("web", Web);
        var id = _engines.OpenConflict("web");
        await using var sync = Sync();

        var invalid = await Assert.ThrowsAsync<AgentFailure>(() => sync.Dispatch.DispatchAsync("conflict:../../x", null, null, false, default));
        Assert.Equal(400, invalid.Status);
        var none = await Assert.ThrowsAsync<AgentFailure>(() => sync.Dispatch.DispatchAsync(id, null, null, false, default));
        Assert.Equal("no-running-vm", none.Code);
        Vm("remote", "lab-vm");
        var other = await Assert.ThrowsAsync<AgentFailure>(() => sync.Dispatch.DispatchAsync(id, "remote", "gone-vm", false, default));
        Assert.Equal("no-running-vm", other.Code);
        var closed = await Assert.ThrowsAsync<AgentFailure>(() => sync.Dispatch.DispatchAsync("conflict:abc", null, null, false, default));
        Assert.Equal(404, closed.Status);
    }

    [Fact]
    public async Task A_new_conflict_is_dispatched_automatically_once_ever()
    {
        var vm = Vm("remote", "lab-vm");
        _engines.Put("web", Web);
        var id = _engines.OpenConflict("web");
        vm.Agent = _ => { }; // the agent does not resolve it: the conflict stays open
        await using (var sync = Sync(auto: true))
        {
            await sync.SyncAsync(full: false, default);
            await sync.Dispatch.IdleAsync();
            Assert.Equal("failed", Assert.Single(sync.Dispatch.Statuses()).State);
            await sync.SyncAsync(full: false, default);
            await sync.Dispatch.IdleAsync();
        }

        Assert.Equal(1, vm.AgentRuns);

        // After a restart too: the dispatched ids are kept with the agent's data.
        await using (var restarted = Sync(auto: true))
        {
            await restarted.SyncAsync(full: false, default);
            await restarted.Dispatch.IdleAsync();
            Assert.Empty(restarted.Dispatch.Statuses());
        }

        Assert.Equal(1, vm.AgentRuns);
        Assert.Contains(id, File.ReadAllText(Path.Combine(_root, "agent", "vm-profiles.json")));

        // An agent the VM already started on it (the guest's heartbeat) is not started twice automatically.
        var second = _engines.OpenConflict("web");
        vm.Write($".state/conflicts/{second["conflict:".Length..]}.started", "");
        await using (var again = Sync(auto: true))
        {
            await again.SyncAsync(full: false, default);
            await again.Dispatch.IdleAsync();
            Assert.Equal("skipped", again.Dispatch.Statuses().Single(s => s.Id == second).State);
        }

        Assert.Equal(1, vm.AgentRuns);
    }

    [Fact]
    public async Task An_automatic_dispatch_that_found_no_reachable_VM_is_tried_again()
    {
        var vm = Vm("remote", "lab-vm");
        _engines.Put("web", Web);
        var id = _engines.OpenConflict("web");
        vm.Agent = path => File.WriteAllText(path, Web.Replace("\"20\"", "\"26\""));
        await using var sync = Sync(auto: true);

        // The VM is listed as running but cannot be reached: not counted as dispatched.
        vm.Offline = true;
        await sync.SyncAsync(full: false, default);
        await sync.Dispatch.IdleAsync();
        Assert.Equal("failed", Assert.Single(sync.Dispatch.Statuses()).State);
        Assert.False(sync.Memory.Dispatched(id));
        Assert.Equal(0, vm.AgentRuns);

        // Once it answers, the next pass dispatches it.
        vm.Offline = false;
        await sync.SyncAsync(full: false, default);
        await sync.Dispatch.IdleAsync();
        Assert.Equal("resolved", Assert.Single(sync.Dispatch.Statuses()).State);
        Assert.True(sync.Memory.Dispatched(id));
        Assert.Equal(1, vm.AgentRuns);
        Assert.Empty(_engines.Conflicts);
    }

    [Fact]
    public async Task Of_many_automatic_starts_on_one_conflict_exactly_one_claims_it()
    {
        // Two automatic starts racing (this device, the guest's heartbeat): only one creates the claim.
        var folder = Path.Combine(_root, "race");
        var bin = Path.Combine(_root, "race-bin");
        Directory.CreateDirectory(folder);
        Directory.CreateDirectory(bin);
        File.WriteAllText(Path.Combine(bin, "claude"), "#!/bin/bash\nsleep 0.2\nexit 0\n");
        File.SetUnixFileMode(Path.Combine(bin, "claude"), UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        var conflict = new JsonObject { ["id"] = "conflict:abcd", ["profile"] = "web" };

        var runs = Enumerable.Range(0, 8).Select(async i =>
        {
            var script = ProfileConflictDispatch.RunScript("abcd", $"abcd-{i:x12}", conflict, "resolve @DIR@", automatic: true, TimeSpan.FromSeconds(5));
            var start = new ProcessStartInfo("bash", "-s") { RedirectStandardInput = true, RedirectStandardOutput = true, UseShellExecute = false };
            start.Environment["CONSTRUCT_PROJECTS_STORE"] = folder;
            start.Environment["PATH"] = bin + ":" + Environment.GetEnvironmentVariable("PATH");
            start.Environment["WORKSPACE_ROOT"] = folder;
            using var process = Process.Start(start)!;
            await process.StandardInput.WriteAsync(script);
            process.StandardInput.Close();
            var output = await process.StandardOutput.ReadToEndAsync();
            await process.WaitForExitAsync();
            return output.Trim();
        }).ToArray();
        var outputs = await Task.WhenAll(runs);

        Assert.Single(outputs, o => o.StartsWith("NORESOLVED", StringComparison.Ordinal));
        Assert.Equal(7, outputs.Count(o => o == "ALREADY"));
        Assert.True(File.Exists(Path.Combine(folder, ".state", "conflicts", "abcd.started")));
    }

    [Fact]
    public async Task The_local_API_syncs_and_dispatches()
    {
        await using var agent = await TestAgent.StartAsync();
        var sync = await agent.Api.PostAsync("api/profiles/sync", null);
        Assert.Equal(HttpStatusCode.Conflict, sync.StatusCode);
        Assert.Contains("no-store", await sync.Content.ReadAsStringAsync());
        var invalid = await agent.Api.PostAsync("api/profiles/conflicts/conflict:zz/dispatch", null);
        Assert.Equal(HttpStatusCode.BadRequest, invalid.StatusCode);
        Assert.Equal("[]", (await agent.GetAsync("api/profiles/conflicts/status")).ToJsonString());
    }

    // ---- fakes -------------------------------------------------------------------------------------

    /// <summary>
    /// A VM's projects folder as a directory: the scripts run in a real bash with <c>CONSTRUCT_PROJECTS_STORE</c> pointing
    /// at it, and a fake <c>claude</c> first on the PATH that calls <see cref="Agent"/> with the resolution's path.
    /// </summary>
    private sealed class FolderVm
    {
        private readonly string _bin;

        public FolderVm(string root)
        {
            Folder = Path.Combine(root, "projects");
            _bin = Path.Combine(root, "bin");
            Directory.CreateDirectory(Folder);
            Directory.CreateDirectory(_bin);
            File.WriteAllText(Path.Combine(_bin, "claude"), """
                #!/bin/bash
                for a; do p="$a"; done
                details="$(printf '%s' "$p" | grep -o '/[^ ]*/[0-9a-f-]*\.json' | grep -v resolved | head -n 1)"
                out="$(printf '%s' "$p" | grep -o '/[^ ]*\.resolved\.json' | head -n 1)"
                printf '%s\n%s\n' "$details" "$out" > "$FAKE_AGENT_CALL"
                while [ ! -e "$FAKE_AGENT_DONE" ]; do sleep 0.05; done
                exit 0
                """);
            File.SetUnixFileMode(Path.Combine(_bin, "claude"), UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
            Transport.ScriptHandler = RunAsync;
        }

        public string Folder { get; }

        public FakeSshTransport Transport { get; } = new();

        /// <summary>What the VM's agent does with the path of its resolution file.</summary>
        public Action<string>? Agent { get; set; }

        public int AgentRuns { get; private set; }

        public string AgentSaw { get; private set; } = "";

        /// <summary>The path of the details file the agent was given.</summary>
        public string AgentPath { get; private set; } = "";

        /// <summary>While set, every script fails as an unreachable VM would.</summary>
        public bool Offline { get; set; }

        public string[] Files(string directory, string pattern) =>
            Directory.Exists(Path.Combine(Folder, directory)) ? Directory.GetFiles(Path.Combine(Folder, directory), pattern) : [];

        /// <summary>Runs in the VM just before a write script (an edit crossing the write).</summary>
        public Action? BeforeWrite { get; set; }

        public void Write(string path, string content)
        {
            var full = Path.Combine(Folder, path);
            Directory.CreateDirectory(Path.GetDirectoryName(full)!);
            File.WriteAllText(full, content);
        }

        public void Delete(string path) => File.Delete(Path.Combine(Folder, path));

        public bool Exists(string path) => File.Exists(Path.Combine(Folder, path));

        public string? Read(string path) => Exists(path) ? File.ReadAllText(Path.Combine(Folder, path)) : null;

        public string Mode(string path) => Convert.ToString((int)File.GetUnixFileMode(Path.Combine(Folder, path)), 8);

        public JsonObject? Profile(string name) => Read(name + ".json") is { } text ? JsonNode.Parse(text)!.AsObject() : null;

        public long? Rev(string name) => Read($".state/{name}.rev") is { } text ? long.Parse(text.Trim(), System.Globalization.CultureInfo.InvariantCulture) : null;

        private async Task<ProcessResult> RunAsync(string script, CancellationToken ct)
        {
            if (Offline) throw new IOException("ssh: connect to host: Connection timed out");
            if (script.Contains("\nop ", StringComparison.Ordinal)) BeforeWrite?.Invoke();
            var call = Path.Combine(Path.GetDirectoryName(Folder)!, "agent-call");
            var done = Path.Combine(Path.GetDirectoryName(Folder)!, "agent-done");
            File.Delete(call);
            File.Delete(done);
            var start = new ProcessStartInfo("bash", "-s") { RedirectStandardInput = true, RedirectStandardOutput = true, UseShellExecute = false };
            start.Environment["CONSTRUCT_PROJECTS_STORE"] = Folder;
            start.Environment["PATH"] = _bin + ":" + Environment.GetEnvironmentVariable("PATH");
            start.Environment["HOME"] = Path.GetDirectoryName(Folder)!;
            start.Environment["WORKSPACE_ROOT"] = Path.GetDirectoryName(Folder)!;
            start.Environment["FAKE_AGENT_CALL"] = call;
            start.Environment["FAKE_AGENT_DONE"] = done;
            using var process = Process.Start(start)!;
            await process.StandardInput.WriteAsync(script);
            process.StandardInput.Close();
            var output = process.StandardOutput.ReadToEndAsync(ct);

            // The fake agent waits for the test's side: read the details, write the resolution, let it exit.
            while (!output.IsCompleted)
            {
                if (File.Exists(call) && File.ReadAllLines(call) is [var details, var resolved, ..] && details.Length > 0)
                {
                    AgentRuns++;
                    AgentPath = details;
                    AgentSaw = File.ReadAllText(details);
                    Agent?.Invoke(resolved);
                    File.Delete(call);
                    await File.WriteAllTextAsync(done, "", ct);
                }

                await Task.WhenAny(output, Task.Delay(20, ct));
            }

            await process.WaitForExitAsync(ct);
            return new ProcessResult(process.ExitCode, await output);
        }
    }

    /// <summary>The store's engine (<c>store</c>) and an engine outside the store (<c>remote</c>, E12) with profiles in memory.</summary>
    private sealed class StoreEngines : IDeviceEngines
    {
        private readonly object _lock = new();
        private readonly Dictionary<string, (long Revision, JsonObject Profile)> _profiles = new(StringComparer.Ordinal);
        private readonly Dictionary<string, long> _tombstones = new(StringComparer.Ordinal);
        private readonly Dictionary<(string, long), JsonObject> _history = [];
        private long _revision;
        private int _conflicts;

        public List<string> Calls { get; } = [];

        public List<JsonObject> Conflicts { get; } = [];

        public Dictionary<string, long?> PutBases { get; } = new(StringComparer.Ordinal);

        /// <summary>Profiles whose PUT and DELETE fail as if the store's engine could not reach its store.</summary>
        public HashSet<string> Failing { get; } = new(StringComparer.Ordinal);

        /// <summary>When set, <c>GET profiles</c> lists no tombstones (an engine before includeDeleted).</summary>
        public bool NoTombstones { get; set; }

        public IReadOnlyList<EngineView> List() =>
        [
            new("store", "Home", "https://store.example.test", new string('A', 64), "engine-store", true, true, true),
            new("remote", "Lab host", "https://lab.example.test", new string('B', 64), "engine-remote", false, true, false),
        ];

        public void Put(string name, string json)
        {
            lock (_lock) Store(name, JsonNode.Parse(json)!.AsObject());
        }

        public void Remove(string name)
        {
            lock (_lock) Tombstone(name);
        }

        public long? Deleted(string name)
        {
            lock (_lock) return _tombstones.TryGetValue(name, out var at) ? at : null;
        }

        private void Store(string name, JsonObject profile)
        {
            _profiles[name] = (++_revision, (JsonObject)profile.DeepClone());
            _history[(name, _revision)] = (JsonObject)profile.DeepClone();
            _tombstones.Remove(name);
        }

        private long Tombstone(string name)
        {
            _profiles.Remove(name);
            return _tombstones[name] = ++_revision;
        }

        public JsonObject? Profile(string name)
        {
            lock (_lock) return _profiles.TryGetValue(name, out var p) ? p.Profile : null;
        }

        public long? Revision(string name)
        {
            lock (_lock) return _profiles.TryGetValue(name, out var p) ? p.Revision : null;
        }

        public string OpenConflict(string name)
        {
            lock (_lock)
            {
                var id = "conflict:" + (++_conflicts).ToString("x4", System.Globalization.CultureInfo.InvariantCulture);
                var current = _profiles[name].Profile;
                Conflicts.Add(new JsonObject
                {
                    ["id"] = id, ["profile"] = name, ["profileRevision"] = _profiles[name].Revision, ["fields"] = new JsonArray("sdks.node"),
                    ["base"] = current.DeepClone(), ["ours"] = current.DeepClone(), ["theirs"] = current.DeepClone(), ["merged"] = current.DeepClone(),
                });
                return id;
            }
        }

        public Task<JsonNode?> SendAsync(string engine, HttpMethod method, string path, JsonNode? body, CancellationToken ct)
        {
            lock (_lock)
            {
                Calls.Add($"{engine} {method.Method} {path}");
                if (engine != "store") throw new AgentFailure(409, "not-participating", "No replica here.");
                var query = path.Split('?');
                var parts = query[0].Split('/').Select(Uri.UnescapeDataString).ToArray();
                return Task.FromResult<JsonNode?>((method.Method, parts) switch
                {
                    ("POST", ["profiles", "sync"]) => new JsonObject { ["vms"] = 0, ["profiles"] = _profiles.Count, ["conflicts"] = Conflicts.Count },
                    ("GET", ["profiles"]) => new JsonArray(_profiles.Select(p => (JsonNode)new JsonObject { ["name"] = p.Key, ["revision"] = p.Value.Revision, ["deleted"] = false })
                        .Concat(query.Length > 1 && query[1] == "includeDeleted=true" && !NoTombstones
                            ? _tombstones.Select(t => (JsonNode)new JsonObject { ["name"] = t.Key, ["revision"] = t.Value, ["deleted"] = true })
                            : []).ToArray()),
                    ("GET", ["profiles", var name]) => _profiles.TryGetValue(name, out var p)
                        ? new JsonObject { ["name"] = name, ["revision"] = p.Revision, ["profile"] = p.Profile.DeepClone() }
                        : throw new AgentFailure(404, "not-found", "No such profile."),
                    ("PUT" or "DELETE", ["profiles", var name]) when Failing.Contains(name) =>
                        throw new AgentFailure(503, "store-unavailable", "The store is not reachable; edits stay queued."),
                    ("PUT", ["profiles", var name]) => Write(name, body!["profile"]!.AsObject(), body["baseRevision"]?.GetValue<long>()),
                    ("DELETE", ["profiles", var name]) => Delete(name),
                    ("GET", ["profile-conflicts"]) => new JsonArray(Conflicts.Select(c => c.DeepClone()).ToArray()),
                    ("POST", ["profile-conflicts", var id, "resolve"]) => Resolve(id, body!["profile"]!.AsObject()),
                    _ => throw new AgentFailure(404, "not-found", "No such route: " + path),
                });
            }
        }

        private JsonObject Write(string name, JsonObject profile, long? baseRevision)
        {
            PutBases[name] = baseRevision;

            // As the engine: a file unchanged since its base is no edit; the answer is the profile as it is now.
            if (baseRevision is { } b && _history.TryGetValue((name, b), out var at) && ProfileRules.Equivalent(profile, at))
            {
                return _profiles.TryGetValue(name, out var now)
                    ? new JsonObject { ["status"] = "written", ["revision"] = now.Revision, ["file"] = Encoding.UTF8.GetString(VmProfileFolder.Format(now.Profile)) }
                    : new JsonObject { ["status"] = "written", ["revision"] = _tombstones[name], ["file"] = null };
            }

            if (_profiles.TryGetValue(name, out var current) && baseRevision != current.Revision && !ProfileRules.Equivalent(profile, current.Profile))
                return new JsonObject { ["status"] = "conflict", ["conflictId"] = OpenConflict(name), ["fields"] = new JsonArray("sdks.node") };
            if (!_profiles.ContainsKey(name) && _tombstones.ContainsKey(name) && baseRevision is not null)
                return new JsonObject { ["status"] = "conflict", ["conflictId"] = "conflict:dead", ["fields"] = new JsonArray("deleted") };
            Store(name, profile);
            return new JsonObject { ["status"] = "written", ["revision"] = _revision, ["file"] = Encoding.UTF8.GetString(VmProfileFolder.Format(profile)) };
        }

        private JsonObject Delete(string name) =>
            new() { ["status"] = "written", ["revision"] = Tombstone(name), ["file"] = null };

        private JsonObject Resolve(string id, JsonObject profile)
        {
            if (Conflicts.RemoveAll(c => c["id"]!.GetValue<string>() == id) == 0) return new JsonObject { ["status"] = "closed" };
            var name = profile["name"]!.GetValue<string>();
            Store(name, profile);
            return new JsonObject { ["status"] = "written", ["revision"] = _revision, ["file"] = Encoding.UTF8.GetString(VmProfileFolder.Format(profile)) };
        }
    }
}
