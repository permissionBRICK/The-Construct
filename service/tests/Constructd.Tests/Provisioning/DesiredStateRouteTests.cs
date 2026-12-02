using System.Net;
using Constructd.Api.Contracts;
using Constructd.Core.Abstractions;
using Constructd.Core.Domain;
using Constructd.Core.Logic;
using Constructd.Tests.Support;

namespace Constructd.Tests.Provisioning;

/// <summary><c>GET</c>/<c>PUT /vms/{name}/desired</c>: a VM's stored settings outside a provision request (design 7.5).</summary>
public sealed class DesiredStateRouteTests
{
    private const string Url = $"/api/v1/vms/{ProvisionHarness.Vm}/desired";

    [Fact]
    public async Task A_put_stores_the_settings_changes_nothing_in_the_vm_and_shows_as_waiting()
    {
        await using var h = await ProvisionHarness.StartAsync();
        var empty = await (await h.Client.GetAsync(Url)).ReadAsync<VmDesiredStateResponse>();
        Assert.Null(empty.Desired);
        Assert.Null(empty.Hash);

        var put = await h.Client.PutJsonAsync(Url, ProvisionHarness.Desired("web,api"));
        Assert.Equal(HttpStatusCode.OK, put.StatusCode);
        var stored = await put.ReadAsync<VmDesiredStateResponse>();
        Assert.Equal(["web", "api"], stored.Desired!.Projects);
        Assert.Equal("claude-code", stored.Desired.Settings.AiTools);
        Assert.Equal("alice", stored.UpdatedBy);
        Assert.Empty(h.Ssh.Commands);

        var read = await (await h.Client.GetAsync(Url)).ReadAsync<VmDesiredStateResponse>();
        Assert.Equal(stored.Hash, read.Hash);
        var status = await (await h.Client.GetAsync($"/api/v1/vms/{ProvisionHarness.Vm}/provision-status")).ReadAsync<ProvisionStatusResponse>();
        Assert.True(status.SettingsChanged);
        Assert.Equal(stored.Hash, status.DesiredHash);

        // A provision without settings in its request uses the stored ones; afterwards nothing waits.
        var job = await h.Client.WaitForJobAsync((await (await h.Client.PostJsonAsync($"/api/v1/vms/{ProvisionHarness.Vm}/jobs",
            new { kind = "provision", requestId = "after-put", commit = ProvisionHarness.Commit })).ReadAsync<VmJobAcceptedResponse>()).JobId);
        Assert.Equal(JobState.Succeeded, job.State);
        Assert.Equal("web,api", FakeSshRunner.Variable(h.Ssh.Commands.Single(c => c.Contains("bin/provision.sh", StringComparison.Ordinal)), "PROJECTS"));
        status = await (await h.Client.GetAsync($"/api/v1/vms/{ProvisionHarness.Vm}/provision-status")).ReadAsync<ProvisionStatusResponse>();
        Assert.False(status.SettingsChanged);

        // A second change waits again.
        await h.Client.PutJsonAsync(Url, ProvisionHarness.Desired("web"));
        status = await (await h.Client.GetAsync($"/api/v1/vms/{ProvisionHarness.Vm}/provision-status")).ReadAsync<ProvisionStatusResponse>();
        Assert.True(status.SettingsChanged);
    }

    [Fact]
    public async Task Invalid_settings_are_refused_by_field()
    {
        await using var h = await ProvisionHarness.StartAsync();
        var response = await h.Client.PutJsonAsync(Url, new { projects = new[] { "bad name" }, settings = new { } });
        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
        Assert.Contains("\"projects\"", await response.Content.ReadAsStringAsync(), StringComparison.Ordinal);
        response = await h.Client.PutJsonAsync(Url, new { projects = Array.Empty<string>(), settings = new { seedUser = "Root;x" } });
        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
        response = await h.Client.PutJsonAsync(Url, new { projects = Array.Empty<string>(), settings = new { swapSizeGb = "256" } });
        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
        Assert.Contains("\"settings.swapSizeGb\"", await response.Content.ReadAsStringAsync(), StringComparison.Ordinal);
        response = await h.Client.PutJsonAsync(Url, new { projects = Array.Empty<string>(), settings = new { historyRetentionDays = 4000 } });
        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
        Assert.Contains("\"settings.historyRetentionDays\"", await response.Content.ReadAsStringAsync(), StringComparison.Ordinal);
        response = await h.Client.PutJsonAsync(Url, new { projects = Array.Empty<string>(), settings = new { historyRetentionDays = -1 } });
        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
        Assert.Null((await (await h.Client.GetAsync(Url)).ReadAsync<VmDesiredStateResponse>()).Desired);
    }

    [Fact]
    public async Task The_coding_agents_are_stored_wait_for_the_next_provision_and_are_validated()
    {
        await using var h = await ProvisionHarness.StartAsync();
        var put = await h.Client.PutJsonAsync(Url, new { projects = Array.Empty<string>(), settings = new { }, codingAgents = new[] { "codex", "antigravity" } });
        Assert.Equal(HttpStatusCode.OK, put.StatusCode);
        Assert.Equal(["codex", "antigravity"], (await put.ReadAsync<VmDesiredStateResponse>()).Desired!.CodingAgents);
        Assert.True((await (await h.Client.GetAsync($"/api/v1/vms/{ProvisionHarness.Vm}/provision-status")).ReadAsync<ProvisionStatusResponse>()).SettingsChanged);

        var job = await h.Client.WaitForJobAsync((await (await h.Client.PostJsonAsync($"/api/v1/vms/{ProvisionHarness.Vm}/jobs",
            new { kind = "provision", requestId = "agents", commit = ProvisionHarness.Commit })).ReadAsync<VmJobAcceptedResponse>()).JobId);
        Assert.Equal(JobState.Succeeded, job.State);
        Assert.Equal("codex,antigravity", FakeSshRunner.Variable(h.Ssh.Commands.Single(c => c.Contains("bin/provision.sh", StringComparison.Ordinal)), "AI_TOOLS"));

        foreach (var agents in new[] { new[] { "vim" }, new[] { "codex", "codex" }, new string?[] { null } })
        {
            var refused = await h.Client.PutJsonAsync(Url, new { projects = Array.Empty<string>(), settings = new { }, codingAgents = agents });
            Assert.Equal(HttpStatusCode.BadRequest, refused.StatusCode);
            Assert.Contains("\"codingAgents\"", await refused.Content.ReadAsStringAsync(), StringComparison.Ordinal);
        }
        Assert.Equal(["codex", "antigravity"], (await (await h.Client.GetAsync(Url)).ReadAsync<VmDesiredStateResponse>()).Desired!.CodingAgents);
    }

    [Fact]
    public async Task The_stored_swap_size_reaches_the_guest()
    {
        await using var h = await ProvisionHarness.StartAsync();
        var put = await h.Client.PutJsonAsync(Url, new { projects = new[] { "default" }, settings = new { seedUser = "agent", swapSizeGb = "0" } });
        Assert.Equal(HttpStatusCode.OK, put.StatusCode);
        Assert.Equal("0", (await put.ReadAsync<VmDesiredStateResponse>()).Desired!.Settings.SwapSizeGb);

        var job = await h.Client.WaitForJobAsync((await (await h.Client.PostJsonAsync($"/api/v1/vms/{ProvisionHarness.Vm}/jobs",
            new { kind = "provision", requestId = "swap", commit = ProvisionHarness.Commit })).ReadAsync<VmJobAcceptedResponse>()).JobId);
        Assert.Equal(JobState.Succeeded, job.State);
        Assert.Equal("0", FakeSshRunner.Variable(h.Ssh.Commands.Single(c => c.Contains("bin/provision.sh", StringComparison.Ordinal)), "SWAP_SIZE_GB"));
    }

    [Fact]
    public async Task Another_user_can_neither_read_nor_change_them()
    {
        await using var h = await ProvisionHarness.StartAsync();
        await h.Client.PutJsonAsync(Url, ProvisionHarness.Desired());
        var bob = await h.App.CreateUserClientAsync("bob");
        Assert.Equal(HttpStatusCode.Forbidden, (await bob.GetAsync(Url)).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await bob.PutJsonAsync(Url, ProvisionHarness.Desired("other"))).StatusCode);
        var vmClient = h.App.CreateVmTokenClient(h.VmToken!);
        Assert.Equal(HttpStatusCode.Forbidden, (await vmClient.GetAsync(Url)).StatusCode);
        Assert.Equal(["default"], (await (await h.Client.GetAsync(Url)).ReadAsync<VmDesiredStateResponse>()).Desired!.Projects);
    }

    [Fact]
    public async Task Settings_stored_for_an_earlier_vm_of_the_name_are_not_this_vms()
    {
        await using var h = await ProvisionHarness.StartAsync();
        var vm = (await h.App.Vms.GetAsync(ProvisionHarness.Vm, default))!;
        var earlier = new VmDesiredState(["secret-project"], new ProvisionSettings { GitEmail = "someone@example.test" });
        await h.App.Service<IVmDesiredStateSource>().SetDesiredAsync(vm.Name,
            new StoredDesiredState(earlier, new string('a', 64), vm.Created.AddDays(-3), "carol", vm.Created.AddDays(-3)), default);

        Assert.Null((await (await h.Client.GetAsync(Url)).ReadAsync<VmDesiredStateResponse>()).Desired);
        var response = await h.Client.PostJsonAsync($"/api/v1/vms/{ProvisionHarness.Vm}/jobs",
            new { kind = "provision", requestId = "no-settings", commit = ProvisionHarness.Commit });
        Assert.Equal(HttpStatusCode.Conflict, response.StatusCode);
        Assert.Contains("desired-state-missing", await response.Content.ReadAsStringAsync(), StringComparison.Ordinal);
    }

    [Fact]
    public async Task A_row_without_the_creation_time_counts_only_when_written_after_the_vm_was_created()
    {
        await using var h = await ProvisionHarness.StartAsync();
        var vm = (await h.App.Vms.GetAsync(ProvisionHarness.Vm, default))!;
        var store = h.App.Service<IVmDesiredStateSource>();
        var settings = new VmDesiredState(["p"], new ProvisionSettings());
        await store.SetDesiredAsync(vm.Name, new StoredDesiredState(settings, new string('a', 64), vm.Created.AddDays(-1), "carol"), default);
        Assert.Null((await (await h.Client.GetAsync(Url)).ReadAsync<VmDesiredStateResponse>()).Desired);
        await store.SetDesiredAsync(vm.Name, new StoredDesiredState(settings, new string('a', 64), vm.Created.AddMinutes(1), "alice"), default);
        Assert.Equal(["p"], (await (await h.Client.GetAsync(Url)).ReadAsync<VmDesiredStateResponse>()).Desired!.Projects);
    }

    [Fact]
    public async Task The_t3_proxy_address_is_normalized_written_into_the_running_vm_at_once_and_reaches_the_provision()
    {
        await using var h = await ProvisionHarness.StartAsync();
        var put = await h.Client.PutJsonAsync(Url, new { projects = Array.Empty<string>(), settings = new { t3CodeProxyUrl = " https://t3.example.test:8443/ " } });
        Assert.Equal(HttpStatusCode.OK, put.StatusCode);
        var stored = await put.ReadAsync<VmDesiredStateResponse>();
        Assert.Equal("https://t3.example.test:8443", stored.Desired!.Settings.T3CodeProxyUrl);
        Assert.True(stored.T3CodeProxyUrlApplied);
        var live = h.Ssh.Calls.Single(c => c.StandardInput?.Contains("t3-proxy-url", StringComparison.Ordinal) == true);
        Assert.Contains("url='https://t3.example.test:8443'", live.StandardInput, StringComparison.Ordinal);

        // The address applies at once: it never leaves a reprovision waiting, and an unchanged one is not written again.
        Assert.Equal(ProvisionScript.DesiredHash(new VmDesiredState([], new ProvisionSettings())), stored.Hash);
        var again = await (await h.Client.PutJsonAsync(Url, new { projects = Array.Empty<string>(), settings = new { t3CodeProxyUrl = "https://t3.example.test:8443" } }))
            .ReadAsync<VmDesiredStateResponse>();
        Assert.Null(again.T3CodeProxyUrlApplied);
        Assert.Single(h.Ssh.Calls, c => c.StandardInput?.Contains("t3-proxy-url", StringComparison.Ordinal) == true);

        var job = await h.Client.WaitForJobAsync((await (await h.Client.PostJsonAsync($"/api/v1/vms/{ProvisionHarness.Vm}/jobs",
            new { kind = "provision", requestId = "proxy", commit = ProvisionHarness.Commit })).ReadAsync<VmJobAcceptedResponse>()).JobId);
        Assert.Equal(JobState.Succeeded, job.State);
        Assert.Equal("https://t3.example.test:8443", FakeSshRunner.Variable(h.Ssh.Commands.Single(c => c.Contains("bin/provision.sh", StringComparison.Ordinal)), "T3CODE_PROXY_URL"));

        // Empty removes it.
        var removed = await (await h.Client.PutJsonAsync(Url, new { projects = Array.Empty<string>(), settings = new { t3CodeProxyUrl = "" } })).ReadAsync<VmDesiredStateResponse>();
        Assert.True(removed.T3CodeProxyUrlApplied);
        Assert.Contains(h.Ssh.Calls, c => c.StandardInput?.Contains("url=''", StringComparison.Ordinal) == true);
    }

    [Fact]
    public async Task An_explicitly_submitted_t3_proxy_address_reaches_the_running_vm_even_when_it_is_the_stored_one()
    {
        await using var h = await ProvisionHarness.StartAsync();
        static bool Live(SshCall c) => c.StandardInput?.Contains("t3-proxy-url", StringComparison.Ordinal) == true;
        var empty = new { projects = Array.Empty<string>(), settings = new { t3CodeProxyUrl = "" } };

        // Nothing stored, but the guest holds an address on its own: an explicit clear still reaches it.
        var cleared = await (await h.Client.PutJsonAsync(Url + "?applyT3CodeProxyUrl=true", empty)).ReadAsync<VmDesiredStateResponse>();
        Assert.True(cleared.T3CodeProxyUrlApplied);
        Assert.Contains("url=''", Assert.Single(h.Ssh.Calls, Live).StandardInput, StringComparison.Ordinal);

        // An omitted address with the flag is a clear too.
        var omitted = await (await h.Client.PutJsonAsync(Url + "?applyT3CodeProxyUrl=true", new { projects = Array.Empty<string>(), settings = new { } }))
            .ReadAsync<VmDesiredStateResponse>();
        Assert.Equal("", omitted.Desired!.Settings.T3CodeProxyUrl);
        Assert.Equal(2, h.Ssh.Calls.Count(Live));

        // A retry of the same address (after a write that failed) is written again; without the flag it is not.
        var set = new { projects = Array.Empty<string>(), settings = new { t3CodeProxyUrl = "https://t3.example.test" } };
        Assert.True((await (await h.Client.PutJsonAsync(Url, set)).ReadAsync<VmDesiredStateResponse>()).T3CodeProxyUrlApplied);
        Assert.Null((await (await h.Client.PutJsonAsync(Url, set)).ReadAsync<VmDesiredStateResponse>()).T3CodeProxyUrlApplied);
        Assert.Equal(3, h.Ssh.Calls.Count(Live));
        Assert.True((await (await h.Client.PutJsonAsync(Url + "?applyT3CodeProxyUrl=true", set)).ReadAsync<VmDesiredStateResponse>()).T3CodeProxyUrlApplied);
        Assert.Equal(4, h.Ssh.Calls.Count(Live));

        // An unrelated save without the flag and without the address never touches the VM.
        await h.Client.PutJsonAsync(Url, new { projects = new[] { "web" }, settings = new { } });
        Assert.Equal(4, h.Ssh.Calls.Count(Live));
    }

    [Fact]
    public async Task An_invalid_t3_proxy_address_is_refused()
    {
        await using var h = await ProvisionHarness.StartAsync();
        foreach (var bad in new[] { "ftp://t3.example.test", "https://t3.example.test/path", "https://user@t3.example.test", "https://t3.example.test:70000", "https://t3.example.test\nx" })
        {
            var response = await h.Client.PutJsonAsync(Url, new { projects = Array.Empty<string>(), settings = new { t3CodeProxyUrl = bad } });
            Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
            Assert.Contains("\"settings.t3CodeProxyUrl\"", await response.Content.ReadAsStringAsync(), StringComparison.Ordinal);
        }
        Assert.DoesNotContain(h.Ssh.Calls, c => c.StandardInput?.Contains("t3-proxy-url", StringComparison.Ordinal) == true);
    }
}
