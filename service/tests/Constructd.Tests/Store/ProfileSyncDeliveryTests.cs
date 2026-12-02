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
}
