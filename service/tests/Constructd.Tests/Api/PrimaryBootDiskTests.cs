using System.Net;
using System.Net.Http.Json;
using Constructd.Api.Contracts;
using Constructd.Core.Domain;
using Constructd.Tests.Support;

namespace Constructd.Tests.Api;

/// <summary><c>/vms/{name}/boot</c> (automatic checkpoints, start with host) and <c>/vms/{name}/disk</c> (size at the next reinstall).</summary>
public sealed class PrimaryBootDiskTests
{
    private static async Task<(TestApp App, HttpClient Client)> WithVmAsync(bool checkpoints = true)
    {
        var app = new TestApp();
        var client = await app.CreateUserClientAsync("admin", Role.Admin);
        app.Driver.Capabilities = app.Driver.Capabilities with { Checkpoints = checkpoints };
        client.DefaultRequestHeaders.Add("X-Construct-Operation-Key", "boot-disk");
        var response = await client.PostAsJsonAsync("/api/v1/vms", new { name = "boot-vm", cpu = 2, ramGb = 4, diskGb = 40 });
        response.EnsureSuccessStatusCode();
        var accepted = await response.Content.ReadFromJsonAsync<VmCreateAcceptedProbe>();
        Assert.Equal(JobState.Succeeded, (await client.WaitForJobAsync(accepted!.JobId)).State);
        client.DefaultRequestHeaders.Remove("X-Construct-Operation-Key");
        return (app, client);
    }

    private sealed record VmCreateAcceptedProbe(string JobId);

    [Fact]
    public async Task Automatic_checkpoints_are_read_and_written_at_once_on_a_host_with_checkpoints()
    {
        var (app, client) = await WithVmAsync();
        using var _ = app; using var __ = client;
        var read = await client.GetFromJsonAsync<VmBootResponse>("/api/v1/vms/boot-vm/boot");
        Assert.True(read!.CheckpointsSupported);
        Assert.False(read.AutomaticCheckpoints);
        Assert.Equal("idle-policy", read.StartWithHostFollows);

        var set = await client.PutAsJsonAsync("/api/v1/vms/boot-vm/boot", new { automaticCheckpoints = true });
        Assert.True(set.IsSuccessStatusCode, await set.Content.ReadAsStringAsync());
        Assert.True((await set.Content.ReadFromJsonAsync<VmBootResponse>())!.AutomaticCheckpoints);
        Assert.Contains("checkpoints:boot-vm:True", app.Driver.Calls);

        var missing = await client.PutAsJsonAsync("/api/v1/vms/boot-vm/boot", new { });
        Assert.Equal(HttpStatusCode.BadRequest, missing.StatusCode);
    }

    [Fact]
    public async Task A_host_without_checkpoints_reports_them_unsupported_and_refuses_the_switch()
    {
        var (app, client) = await WithVmAsync(checkpoints: false);
        using var _ = app; using var __ = client;
        var read = await client.GetFromJsonAsync<VmBootResponse>("/api/v1/vms/boot-vm/boot");
        Assert.False(read!.CheckpointsSupported);
        Assert.False(read.AutomaticCheckpoints);
        var set = await client.PutAsJsonAsync("/api/v1/vms/boot-vm/boot", new { automaticCheckpoints = true });
        Assert.Equal(HttpStatusCode.Conflict, set.StatusCode);
        Assert.Contains("unsupported-on-host", await set.Content.ReadAsStringAsync(), StringComparison.Ordinal);
        Assert.DoesNotContain(app.Driver.Calls, c => c.StartsWith("checkpoints:", StringComparison.Ordinal));
    }

    [Fact]
    public async Task The_disk_size_waits_for_the_next_reinstall_and_is_checked()
    {
        var (app, client) = await WithVmAsync();
        using var _ = app; using var __ = client;
        var read = await client.GetFromJsonAsync<VmDiskResponse>("/api/v1/vms/boot-vm/disk");
        Assert.Equal(40, read!.Current);
        Assert.Equal(40, read.Desired);
        Assert.False(read.Pending);
        Assert.Equal(8, read.MinimumGb);

        var set = await client.PutAsJsonAsync("/api/v1/vms/boot-vm/disk", new { diskGb = 120 });
        Assert.True(set.IsSuccessStatusCode, await set.Content.ReadAsStringAsync());
        var view = (await set.Content.ReadFromJsonAsync<VmDiskResponse>())!;
        Assert.Equal(40, view.Current);
        Assert.Equal(120, view.Desired);
        Assert.True(view.Pending);
        // Nothing is resized in place.
        Assert.Equal(40, (await app.Vms.GetAsync("boot-vm", default))!.DiskGb);

        foreach (var bad in new[] { 4, 9000 })
        {
            var refused = await client.PutAsJsonAsync("/api/v1/vms/boot-vm/disk", new { diskGb = bad });
            Assert.Equal(HttpStatusCode.BadRequest, refused.StatusCode);
            Assert.Contains("diskGb", await refused.Content.ReadAsStringAsync(), StringComparison.Ordinal);
        }
    }
}
