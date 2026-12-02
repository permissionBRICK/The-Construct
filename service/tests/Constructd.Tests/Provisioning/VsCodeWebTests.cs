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
            Assert.Contains("echo \"vscode-web installed=$installed active=$active\"", script, StringComparison.Ordinal);
        }

        Assert.Contains("systemctl enable --now code-serve-web", VsCodeWebScript.Enable, StringComparison.Ordinal);
        Assert.Contains("exit 3", VsCodeWebScript.Enable, StringComparison.Ordinal);
        Assert.Contains("systemctl disable --now code-serve-web", VsCodeWebScript.Disable, StringComparison.Ordinal);
        Assert.Equal((true, false), VsCodeWebScript.Parse(["noise", "vscode-web installed=yes active=no"]));
        Assert.Equal((false, false), VsCodeWebScript.Parse(["vscode-web installed=yes active=yes", "vscode-web installed=no active=no"]));
        Assert.Null(VsCodeWebScript.Parse(["vscode-web installed=maybe active=yes", "other"]));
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
