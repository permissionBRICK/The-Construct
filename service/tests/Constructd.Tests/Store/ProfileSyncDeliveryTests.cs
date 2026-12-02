using System.Net;
using System.Net.Http.Json;
using System.Text.Json.Nodes;
using Constructd.Api.Contracts;
using Constructd.Core.Abstractions;
using Constructd.Core.Domain;

namespace Constructd.Tests.Store;

/// <summary>
/// Who profile sync reaches: VM owners whose name differs in case from the account that granted the engine
/// <c>D</c>, conflicts no VM's edits are part of (delivered to the account's running primary VMs), and the
/// on-demand pass of <c>POST /profiles/sync</c>.
/// </summary>
public sealed class ProfileSyncDeliveryTests
{
    private const string Web = """{"name":"web","repos":[{"url":"https://example.com/web.git"}],"sdks":{"node":"20"},"provisionCommands":["npm ci"]}""";
    private const string Url = "https://git.example.test/team/configs.git";

    private static async Task RenameOwnerAsync(ProfileSyncHarness h, string vm, string owner)
    {
        var repository = h.App.Service<IVmRepository>();
        var current = (await repository.GetAsync(vm, default))!;
        Assert.True(await repository.UpdateAsync(current with { Owner = owner }, default));
    }

    /// <summary>An upstream version against a device edit of the same field: a conflict no VM's edit is part of.</summary>
    private static async Task<string> UpstreamConflictAsync(HttpClient device)
    {
        var created = await device.PutProfileAsync("/api/v1/profiles/web", Web, null);
        Assert.Equal("merged", (await device.PostUpstreamAsync("web", new UpstreamApplyRequest("op-1", Url, "projects/web.json", "main", "c1",
            JsonNode.Parse(Web)!.AsObject(), new UpstreamBaseRequest("c1", JsonNode.Parse(Web)!.AsObject())))).Status);
        Assert.Equal("written", (await device.PutProfileAsync("/api/v1/profiles/web", Web.Replace("\"20\"", "\"22\""), created.Revision)).Status);
        var conflict = await device.PostUpstreamAsync("web", new UpstreamApplyRequest("op-2", Url, "projects/web.json", "main", "c2",
            JsonNode.Parse(Web.Replace("\"20\"", "\"18\""))!.AsObject(), null));
        Assert.Equal("conflict", conflict.Status);
        return conflict.ConflictId!;
    }

    [Fact]
    public async Task A_VM_owner_named_in_another_case_than_the_granting_account_is_synced()
    {
        await using var h = await ProfileSyncHarness.StartAsync();
        using var device = h.DeviceClient(h.Laptop!);
        var created = await device.PutProfileAsync("/api/v1/profiles/web", Web, null);
        using var one = await h.VmAsync("one", "web");
        await RenameOwnerAsync(h, "one", "ALICE");

        // Replica: the same replica whatever the case of the name.
        Assert.NotNull(h.Sync.Replica("ALICE"));
        Assert.Same(h.Sync.Replica("alice"), h.Sync.Replica("ALICE"));
        Assert.Equal(ProfileSyncHarness.User, h.Sync.Account("Alice"));

        // SyncAccountAsync: the VM of "ALICE" is written back for account "alice".
        await h.SyncAsync();
        Assert.Equal(created.Revision, h.Guests.Rev("one", "web"));

        // A VM write of "ALICE" lands in alice's account instead of 409 not-participating.
        var edit = await one.PutProfileAsync("/api/v1/vms/one/profiles/web", Web.Replace("\"20\"", "\"22\""), created.Revision);
        Assert.Equal("written", edit.Status);
        Assert.Equal("22", (await device.GetFromJsonAsync<ProfileResponse>("/api/v1/profiles/web"))!.Profile["sdks"]!["node"]!.GetValue<string>());

        // ApplyUpstreamAsync: the upstream conflict names the VM of "ALICE" that selects the profile.
        Assert.Equal("merged", (await device.PostUpstreamAsync("web", new UpstreamApplyRequest("op-1", Url, "projects/web.json", "main", "c1",
            JsonNode.Parse(Web)!.AsObject(), new UpstreamBaseRequest("c1", JsonNode.Parse(Web)!.AsObject())))).Status);
        var conflict = await device.PostUpstreamAsync("web", new UpstreamApplyRequest("op-2", Url, "projects/web.json", "main", "c2",
            JsonNode.Parse(Web.Replace("\"20\"", "\"18\""))!.AsObject(), null));
        Assert.Equal("conflict", conflict.Status);
        var view = Assert.Single(await h.Sync.Replica("alice")!.ConflictsAsync(default));
        Assert.Contains(h.Sync.VmOrigin("one"), view.Value.ToJsonString());
    }

    [Fact]
    public async Task A_conflict_no_running_primary_VM_is_part_of_reaches_every_running_primary_VM_but_no_child()
    {
        await using var h = await ProfileSyncHarness.StartAsync();
        using var device = h.DeviceClient(h.Laptop!);
        using var one = await h.VmAsync("one");
        using var two = await h.VmAsync("two");

        // No VM selects "web": before, this conflict reached no agent.
        var id = await UpstreamConflictAsync(device);
        Assert.Equal(id, Assert.Single(await h.HeartbeatAsync(one, "one"))!["id"]!.GetValue<string>());
        Assert.Equal(id, Assert.Single(await h.HeartbeatAsync(two, "two"))!["id"]!.GetValue<string>());
        Assert.Equal(id, Assert.Single((await one.GetFromJsonAsync<List<ProfileConflictResponse>>("/api/v1/vms/one/profile-conflicts"))!).Id);

        // A child VM gets only the conflicts its own edits are part of.
        var replica = h.Sync.Replica(ProfileSyncHarness.User)!;
        var vm = (await h.App.Service<IVmRepository>().GetAsync("one", default))!;
        Assert.Empty(await h.Sync.ConflictsForAsync(replica, vm with { Kind = VmKind.Child }, default));

        // The agent in one resolves it; it is gone for both.
        var resolved = await one.ResolveAsync($"/api/v1/vms/one/profile-conflicts/{id}/resolve", Web.Replace("\"20\"", "\"24\""));
        Assert.Equal("written", resolved.Status);
        Assert.Empty(await h.HeartbeatAsync(one, "one"));
        Assert.Empty(await h.HeartbeatAsync(two, "two"));
    }

    [Fact]
    public async Task A_conflict_a_running_primary_VM_is_part_of_does_not_reach_the_others()
    {
        await using var h = await ProfileSyncHarness.StartAsync();
        using var device = h.DeviceClient(h.Laptop!);
        using var one = await h.VmAsync("one", "web");
        using var three = await h.VmAsync("three");
        var created = await device.PutProfileAsync("/api/v1/profiles/web", Web, null);
        await h.SyncAsync();
        Assert.Equal("written", (await device.PutProfileAsync("/api/v1/profiles/web", Web.Replace("\"20\"", "\"22\""), created.Revision)).Status);
        var edit = await one.PutProfileAsync("/api/v1/vms/one/profiles/web", Web.Replace("\"20\"", "\"18\""), created.Revision);
        Assert.Equal("conflict", edit.Status);

        Assert.Equal(edit.ConflictId, Assert.Single(await h.HeartbeatAsync(one, "one"))!["id"]!.GetValue<string>());
        Assert.Empty(await h.HeartbeatAsync(three, "three"));

        // Once the VM whose edit it holds is not running, the conflict is nobody's: the other primary VM gets it.
        var repository = h.App.Service<IVmRepository>();
        var vm = (await repository.GetAsync("one", default))!;
        Assert.True(await repository.UpdateAsync(vm with { State = VmState.Off }, default));
        Assert.Equal(edit.ConflictId, Assert.Single(await h.HeartbeatAsync(three, "three"))!["id"]!.GetValue<string>());
    }

    [Fact]
    public async Task Sync_reads_a_new_file_in_a_running_primary_VM_at_once_and_counts_the_result()
    {
        await using var h = await ProfileSyncHarness.StartAsync();
        using var device = h.DeviceClient(h.Laptop!);
        using var one = await h.VmAsync("one");
        Assert.Equal("written", (await device.PutProfileAsync("/api/v1/profiles/web", Web, null)).Status);

        // A direct edit the engine has not heard of (no heartbeat): the sync reads it.
        h.Guests.Edit("one", "api", Web.Replace("\"web\"", "\"api\""));
        var response = await device.PostAsync("/api/v1/profiles/sync", null);
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var result = (await response.Content.ReadFromJsonAsync<ProfileSyncResponse>())!;
        Assert.Equal(new ProfileSyncResponse(1, 2, 0), result);
        Assert.Equal(HttpStatusCode.OK, (await device.GetAsync("/api/v1/profiles/api")).StatusCode);
        Assert.NotNull(h.Guests.Rev("one", "api"));

        // Devices only; a VM token is refused.
        Assert.Equal(HttpStatusCode.Forbidden, (await h.Alice.PostAsync("/api/v1/profiles/sync", null)).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await one.PostAsync("/api/v1/profiles/sync", null)).StatusCode);
    }

    [Fact]
    public async Task Sync_on_an_engine_that_holds_no_replica_is_not_participating()
    {
        await using var h = await ProfileSyncHarness.StartAsync();
        using var device = h.DeviceClient(h.Laptop!);
        h.App.Service<Constructd.Sync.Participation.EngineKeyStore>().DeleteGrant(ProfileSyncHarness.User, Construct.Keys.EngineGrants.Records);
        var response = await device.PostAsync("/api/v1/profiles/sync", null);
        Assert.Equal(HttpStatusCode.Conflict, response.StatusCode);
        Assert.Contains("not-participating", await response.Content.ReadAsStringAsync());
    }

    [Fact]
    public async Task Sync_runs_only_the_callers_account_and_answers_503_when_its_store_is_down()
    {
        // A second account whose store is elsewhere (down here), granted D on this engine, with a running VM.
        await using var h = await ProfileSyncHarness.StartAsync(new Dictionary<string, string?>
        {
            ["Constructd:Sync:Stores:0:Account"] = "bob",
            ["Constructd:Sync:Stores:0:Url"] = "http://localhost",
            ["Constructd:Sync:Stores:0:Token"] = "token-bob",
        }, background: false);
        using var device = h.DeviceClient(h.Laptop!);
        var engine = h.App.Service<Constructd.Sync.Participation.EngineKeyStore>();
        foreach (var grant in Construct.Keys.EngineGrants.For(h.Laptop!.Keys!, engine.HostKey.PublicKey, h.EngineId, "bob", "locked")) engine.PutGrant("bob", grant);
        using var bobVm = await h.VmAsync("bobvm");
        await RenameOwnerAsync(h, "bobvm", "bob");
        Assert.NotNull(h.Sync.Replica("bob"));
        h.Sync.ScheduleRead("bobvm");

        // Alice's sync reads and writes nothing in bob's VM.
        var response = await device.PostAsync("/api/v1/profiles/sync", null);
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        lock (h.Guests.Scripts) Assert.DoesNotContain("bobvm", h.Guests.Hosts);

        // The scheduled pass over every account does (the read stayed scheduled).
        await h.SyncAsync();
        lock (h.Guests.Scripts) Assert.Contains("bobvm", h.Guests.Hosts);

        // Bob's own sync, with his store down, is not answered 200: the pass did not complete.
        await Assert.ThrowsAsync<Constructd.Store.Client.StoreUnavailableException>(() => h.Sync.SyncNowAsync("BOB", default));
    }

    [Fact]
    public async Task Sync_answers_503_store_unavailable_when_the_callers_store_is_down()
    {
        // An engine whose account syncs against a stand-alone store; the device enrolled there and at the engine.
        using var directory = new TempDirectory();
        await using var h = await ProfileSyncHarness.StartRemoteAsync("token-a");
        await using var store = new StandaloneStoreFixture(directory.Path, ("token-a", Constructd.Store.Records.ParticipantKind.Engine, h.EngineId));
        h.RemoteStores.Server = store.Handler;
        using var laptop = new TestDevice("laptop", store.Handler, StandaloneStoreFixture.Base);
        using (var anonymous = laptop.Anonymous())
            Assert.Equal(HttpStatusCode.OK, (await laptop.EnrollAsync(anonymous, StandaloneStoreFixture.Account, store.SetupCode)).StatusCode);
        await laptop.CreateKeysAsync();
        h.Grant(laptop.Keys!);
        laptop.EngineTokens[h.EngineId] = await h.EnrollAtEngineAsync(laptop);
        using var device = h.DeviceClient(laptop);
        Assert.Equal(HttpStatusCode.OK, (await device.PostAsync("/api/v1/profiles/sync", null)).StatusCode);

        h.RemoteStores.Down = true;
        var response = await device.PostAsync("/api/v1/profiles/sync", null);
        Assert.Equal(HttpStatusCode.ServiceUnavailable, response.StatusCode);
        Assert.Contains("store-unavailable", await response.Content.ReadAsStringAsync());
    }

    [Fact]
    public async Task Withdrawing_grants_drops_the_replica_file_whatever_the_case_of_the_name()
    {
        using var directory = new TempDirectory();
        await using var h = await ProfileSyncHarness.StartAsync(new Dictionary<string, string?>
        {
            ["Constructd:Persistence"] = "Sqlite",
            ["Constructd:DatabasePath"] = Path.Combine(directory.Path, "constructd.db"),
        });
        Assert.NotNull(h.Sync.Replica("alice"));
        var path = h.Sync.ReplicaPath("alice");
        Assert.Equal(path, h.Sync.ReplicaPath("ALICE"));
        Assert.True(File.Exists(path));

        h.Sync.Drop("ALICE");
        Assert.False(File.Exists(path));
        Assert.False(File.Exists(path + "-wal"));
    }

    [Fact]
    public async Task A_conflict_is_resolved_in_favour_of_the_deletion()
    {
        await using var h = await ProfileSyncHarness.StartAsync();
        using var device = h.DeviceClient(h.Laptop!);
        var id = await UpstreamConflictAsync(device);

        // Exactly one of profile and delete.
        Assert.Equal(HttpStatusCode.BadRequest, (await device.PostAsJsonAsync($"/api/v1/profile-conflicts/{id}/resolve", new ProfileResolveRequest(null))).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await device.PostAsJsonAsync($"/api/v1/profile-conflicts/{id}/resolve",
            new ProfileResolveRequest(JsonNode.Parse(Web)!.AsObject(), true))).StatusCode);

        var response = await device.PostAsJsonAsync($"/api/v1/profile-conflicts/{id}/resolve", new ProfileResolveRequest(null, true));
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var resolved = (await response.Content.ReadFromJsonAsync<ProfileWriteResponse>())!;
        Assert.Equal("written", resolved.Status);
        Assert.Null(resolved.File);
        Assert.Equal(HttpStatusCode.NotFound, (await device.GetAsync("/api/v1/profiles/web")).StatusCode);
        Assert.Empty((await device.GetFromJsonAsync<List<ProfileConflictResponse>>("/api/v1/profile-conflicts"))!);

        // The tombstone is listed only when asked for, at the revision of the deletion.
        Assert.Empty((await device.GetFromJsonAsync<List<ProfileSummary>>("/api/v1/profiles"))!);
        var tombstone = Assert.Single((await device.GetFromJsonAsync<List<ProfileSummary>>("/api/v1/profiles?includeDeleted=true"))!);
        Assert.Equal(new ProfileSummary("web", resolved.Revision!.Value, true), tombstone);

        // A second resolution finds it closed.
        var again = await device.PostAsJsonAsync($"/api/v1/profile-conflicts/{id}/resolve", new ProfileResolveRequest(null, true));
        Assert.Equal("closed", (await again.Content.ReadFromJsonAsync<ProfileWriteResponse>())!.Status);
    }

    [Fact]
    public async Task An_unchanged_file_sent_on_a_revision_before_a_deletion_is_answered_with_the_deletion_not_a_conflict()
    {
        await using var h = await ProfileSyncHarness.StartAsync();
        using var device = h.DeviceClient(h.Laptop!);
        var created = await device.PutProfileAsync("/api/v1/profiles/web", Web, null);
        var deleted = await device.DeleteProfileAsync("/api/v1/profiles/web", created.Revision);
        Assert.Equal("written", deleted.Status);

        // A fresh device (or a stale client) sends the file it holds, unchanged since its revision.
        var stale = await device.PutProfileAsync("/api/v1/profiles/web", Web, created.Revision);
        Assert.Equal("written", stale.Status);
        Assert.Null(stale.File);
        Assert.Equal(deleted.Revision, stale.Revision);
        Assert.Empty((await device.GetFromJsonAsync<List<ProfileConflictResponse>>("/api/v1/profile-conflicts"))!);
        Assert.Equal(HttpStatusCode.NotFound, (await device.GetAsync("/api/v1/profiles/web")).StatusCode);

        // A real edit on that revision still is a conflict with the deletion.
        var edited = await device.PutProfileAsync("/api/v1/profiles/web", Web.Replace("\"20\"", "\"22\""), created.Revision);
        Assert.Equal("conflict", edited.Status);
    }
}
