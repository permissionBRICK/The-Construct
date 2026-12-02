using System.Net;
using Constructd.Api.Contracts;
using Constructd.Core.Logic;
using Constructd.Tests.Support;

namespace Constructd.Tests.Provisioning;

/// <summary><c>/vms/{name}/vscode-web</c>: VS Code web read and switched live, and kept in the VM's settings.</summary>
public sealed class VsCodeWebTests
{
    private const string Url = $"/api/v1/vms/{ProvisionHarness.Vm}/vscode-web";

    [Fact]
    public void The_scripts_take_no_input_and_their_status_line_is_read()
    {
        foreach (var script in new[] { VsCodeWebScript.Status, VsCodeWebScript.Enable, VsCodeWebScript.Disable })
        {
            Assert.Contains("code-serve-web", script, StringComparison.Ordinal);
            Assert.Contains("echo \"vscode-web installed=$installed active=$active port=${port:-}\"", script, StringComparison.Ordinal);
            Assert.Contains("VSCODE_SERVE_WEB_PORT", script, StringComparison.Ordinal);
        }

        Assert.Contains("systemctl enable --now code-serve-web", VsCodeWebScript.Enable, StringComparison.Ordinal);
        Assert.Contains("exit 3", VsCodeWebScript.Enable, StringComparison.Ordinal);
        Assert.Contains("systemctl disable --now code-serve-web", VsCodeWebScript.Disable, StringComparison.Ordinal);
        Assert.Equal((true, false), VsCodeWebScript.Parse(["noise", "vscode-web installed=yes active=no"]));
        Assert.Equal((false, false), VsCodeWebScript.Parse(["vscode-web installed=yes active=yes", "vscode-web installed=no active=no"]));
        Assert.Null(VsCodeWebScript.Parse(["vscode-web installed=maybe active=yes", "other"]));
        Assert.Equal(8443, VsCodeWebScript.ParsePort(["vscode-web installed=yes active=yes port=8443"]));
        Assert.Null(VsCodeWebScript.ParsePort(["vscode-web installed=yes active=yes port="]));
        Assert.Null(VsCodeWebScript.ParsePort(["vscode-web installed=yes active=yes port=99999"]));
        Assert.Equal((true, true), VsCodeWebScript.Parse(["vscode-web installed=yes active=yes port=8443"]));
    }

    [Fact]
    public async Task The_port_is_the_one_the_guest_configured()
    {
        await using var h = await ProvisionHarness.StartAsync();
        h.Ssh.VsCodeWeb = _ => (0, ["vscode-web installed=yes active=yes port=8443"]);
        Assert.Equal(8443, (await (await h.Client.GetAsync(Url)).ReadAsync<VmVsCodeWebResponse>()).Port);
        Assert.Equal(8443, (await (await h.Client.PutJsonAsync(Url, new { on = true })).ReadAsync<VmVsCodeWebResponse>()).Port);
    }

    [Fact]
    public async Task Switches_of_one_VM_run_one_after_the_other_and_the_last_one_stays()
    {
        await using var h = await ProvisionHarness.StartAsync();
        var running = 0;
        var overlapped = false;
        var active = true;
        h.Ssh.VsCodeWeb = call =>
        {
            if (Interlocked.Increment(ref running) > 1) overlapped = true;
            Thread.Sleep(100);
            if (call.StandardInput!.Contains("disable --now", StringComparison.Ordinal)) active = false;
            else if (call.StandardInput!.Contains("enable --now", StringComparison.Ordinal)) active = true;
            Interlocked.Decrement(ref running);
            return (0, [$"vscode-web installed=yes active={(active ? "yes" : "no")}"]);
        };

        var clicks = Enumerable.Range(0, 6).Select(i => h.Client.PutJsonAsync(Url, new { on = i % 2 == 1 })).ToArray();
        await Task.WhenAll(clicks);

        Assert.False(overlapped);
        var desired = await (await h.Client.GetAsync($"/api/v1/vms/{ProvisionHarness.Vm}/desired")).ReadAsync<VmDesiredStateResponse>();
        // Whichever click ran last: the stored choice and the unit agree.
        Assert.Equal(active ? "true" : "false", desired.Desired!.Settings.VsCodeServeWeb);
    }

    [Fact]
    public async Task A_read_reports_the_stored_choice_and_the_guests_service()
    {
        await using var h = await ProvisionHarness.StartAsync();
        h.Ssh.VsCodeWeb = _ => (0, ["vscode-web installed=yes active=no"]);
        var view = await (await h.Client.GetAsync(Url)).ReadAsync<VmVsCodeWebResponse>();
        Assert.True(view.Wanted);
        Assert.True(view.Installed);
        Assert.False(view.Active);
        Assert.Null(view.Applied);
        Assert.Equal(8000, view.Port);
    }

    [Fact]
    public async Task A_switch_is_stored_and_applied_at_once()
    {
        await using var h = await ProvisionHarness.StartAsync();
        h.Ssh.VsCodeWeb = call => call.StandardInput!.Contains("disable --now", StringComparison.Ordinal)
            ? (0, ["vscode-web installed=yes active=no"]) : (0, ["vscode-web installed=yes active=yes"]);

        var off = await h.Client.PutJsonAsync(Url, new { on = false });
        Assert.True(off.IsSuccessStatusCode, await off.Content.ReadAsStringAsync());
        var view = await off.ReadAsync<VmVsCodeWebResponse>();
        Assert.False(view.Wanted);
        Assert.True(view.Applied);
        Assert.False(view.Active);
        Assert.Null(view.Problem);
        var desired = await (await h.Client.GetAsync($"/api/v1/vms/{ProvisionHarness.Vm}/desired")).ReadAsync<VmDesiredStateResponse>();
        Assert.Equal("false", desired.Desired!.Settings.VsCodeServeWeb);
        Assert.Contains(h.Ssh.Calls, c => c.StandardInput == VsCodeWebScript.Disable);
    }

    [Fact]
    public async Task A_vm_without_the_service_gets_it_at_its_next_reprovision()
    {
        await using var h = await ProvisionHarness.StartAsync();
        h.Ssh.VsCodeWeb = _ => (VsCodeWebScript.NotInstalledExit, ["vscode-web installed=no active=no"]);
        var on = await (await h.Client.PutJsonAsync(Url, new { on = true })).ReadAsync<VmVsCodeWebResponse>();
        Assert.True(on.Wanted);
        Assert.False(on.Applied);
        Assert.Equal("not-installed", on.Problem);
        var bad = await h.Client.PutJsonAsync(Url, new { });
        Assert.Equal(HttpStatusCode.BadRequest, bad.StatusCode);
    }
}
