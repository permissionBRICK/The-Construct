using System.Net;
using System.Text;
using Constructd.Api.Contracts;
using Constructd.Core.Abstractions;
using Constructd.Core.Domain;
using Constructd.Tests.Support;

namespace Constructd.Tests.Provisioning;

/// <summary>
/// <c>POST /vms/{name}/token</c> with <c>reprovision</c>: the token is rotated only once the provision that hands it to the
/// VM is admitted, so a busy VM or a host in maintenance never strands the guest on a revoked token.
/// </summary>
public sealed class TokenRotationProvisionTests
{
    private const string Url = $"/api/v1/vms/{ProvisionHarness.Vm}/token";

    /// <summary>The harness with the engine's installed commit as the cached source: a rotation provisions that one.</summary>
    private static async Task<ProvisionHarness> StartAsync(FakeSshRunner? ssh = null)
    {
        var h = await ProvisionHarness.StartAsync(ssh);
        var release = (Constructd.Fakes.FakeReleaseInfo)h.App.Service<IReleaseInfo>();
        release.Installed = release.Installed with { Commit = ProvisionHarness.Commit };
        return h;
    }

    private static async Task<bool> WorksAsync(ProvisionHarness h, string token)
    {
        using var vm = h.App.CreateVmTokenClient(token);
        return (await vm.GetAsync($"/api/v1/vms/{ProvisionHarness.Vm}/identity")).StatusCode == HttpStatusCode.OK;
    }

    [Fact]
    public async Task A_rotation_with_a_reprovision_hands_the_new_token_only_to_the_provision_job()
    {
        await using var h = await StartAsync();
        Assert.Equal(JobState.Succeeded, (await h.RunAsync("first")).State);
        var old = h.VmToken!;
        Assert.True(await WorksAsync(h, old));

        var response = await h.Client.PostJsonAsync(Url, new { reprovision = true, requestId = "rotate-1" });
        Assert.Equal(HttpStatusCode.Accepted, response.StatusCode);
        Assert.DoesNotContain("vmToken", await response.Content.ReadAsStringAsync(), StringComparison.Ordinal);
        var rotated = await response.ReadAsync<VmTokenRotatedResponse>();
        Assert.False(rotated.Replayed);
        var job = await h.Client.WaitForJobAsync(rotated.JobId);
        Assert.Equal((JobKinds.Provision, JobState.Succeeded), (job.Kind, job.State));

        // The old token is revoked; the guest got the new one through the job's secrets.
        Assert.False(await WorksAsync(h, old));
        var stage = h.Ssh.Calls.Last(c => c.Command.StartsWith("umask 077; cat > /tmp/.construct-provision-secrets.", StringComparison.Ordinal));
        var b64 = System.Text.RegularExpressions.Regex.Match(stage.StandardInput!, "CONSTRUCT_VM_TOKEN_B64='([^']+)'").Groups[1].Value;
        Assert.True(await WorksAsync(h, Encoding.UTF8.GetString(Convert.FromBase64String(b64))));

        // A repeat answers the same job and rotates nothing again.
        var repeat = await (await h.Client.PostJsonAsync(Url, new { reprovision = true, requestId = "rotate-1" })).ReadAsync<VmTokenRotatedResponse>();
        Assert.Equal((rotated.JobId, true), (repeat.JobId, repeat.Replayed));
    }

    [Fact]
    public async Task A_busy_vm_refuses_the_rotation_before_the_old_token_is_revoked()
    {
        var ssh = new FakeSshRunner { HoldAt = "provision" };
        await using var h = await StartAsync(ssh);
        var old = h.VmToken!;
        var running = await h.StartAsync("click-1");
        await ssh.Held.Task.WaitAsync(TimeSpan.FromSeconds(10));

        var refused = await h.Client.PostJsonAsync(Url, new { reprovision = true });
        Assert.Equal(HttpStatusCode.Conflict, refused.StatusCode);
        Assert.Contains("operation-in-progress", await refused.Content.ReadAsStringAsync(), StringComparison.Ordinal);
        Assert.True(await WorksAsync(h, old));

        ssh.Release.TrySetResult();
        await h.Client.WaitForJobAsync(running);
        Assert.True(await WorksAsync(h, old));
    }

    [Fact]
    public async Task A_host_in_maintenance_refuses_the_rotation_and_the_old_token_keeps_working()
    {
        await using var h = await StartAsync();
        Assert.Equal(JobState.Succeeded, (await h.RunAsync("first")).State);
        var old = h.VmToken!;
        var gate = h.App.Service<IMaintenanceGate>();
        gate.Enter(MaintenanceState.Maintenance, "update-1");
        try
        {
            var refused = await h.Client.PostJsonAsync(Url, new { reprovision = true });
            Assert.Equal(HttpStatusCode.ServiceUnavailable, refused.StatusCode);
            Assert.Contains("maintenance", await refused.Content.ReadAsStringAsync(), StringComparison.Ordinal);
        }
        finally { gate.Reopen(); }

        Assert.True(await WorksAsync(h, old));
    }

    [Fact]
    public async Task Without_reprovision_the_rotation_answers_the_token_as_before()
    {
        await using var h = await StartAsync();
        var response = await h.Client.PostJsonAsync(Url, new { kind = "primary" });
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.False(string.IsNullOrEmpty((await response.ReadAsync<VmTokenIssuedResponse>()).VmToken));
        Assert.False(await WorksAsync(h, h.VmToken!));
    }
}
