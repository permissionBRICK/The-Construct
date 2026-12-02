using Constructd.Api.Auth;
using Constructd.Api.Contracts;
using Constructd.Api.Infrastructure;
using Constructd.Api.Jobs;
using Constructd.Core.Abstractions;
using Constructd.Core.Domain;
using Constructd.Core.Logic;

namespace Constructd.Api.Endpoints;

/// <summary>
/// <c>GET/PUT /vms/{name}/vscode-web</c>: VS Code web (<c>code serve-web</c>, on the port the guest's config names, 8000
/// by default) of a primary, live; switches of one VM are serialized. A switch
/// is stored in the VM's settings (<see cref="ProvisionSettings.VsCodeServeWeb"/>, so every later provision keeps it) and
/// written into the running VM at once; a VM whose provision did not install it gets it at its next reprovision.
/// Owner or admin, primaries only.
/// </summary>
public static class VsCodeWebEndpoints
{
    public sealed record Request(bool? On);

    public static RouteGroupBuilder MapVsCodeWebEndpoints(this RouteGroupBuilder api)
    {
        api.MapGet("/vms/{name}/vscode-web", (string name, HttpContext http, CancellationToken ct) => ReadOrSave(name, null, http, ct))
            .RequireAuthorization(Policies.User).Produces<VmVsCodeWebResponse>().WithName("GetVmVsCodeWeb");
        api.MapPut("/vms/{name}/vscode-web", (string name, Request request, HttpContext http, CancellationToken ct) => ReadOrSave(name, request, http, ct))
            .RequireAuthorization(Policies.User).Audited("vm.vscode-web").Produces<VmVsCodeWebResponse>().WithName("SetVmVsCodeWeb");
        return api;
    }

    private static async Task<IResult> ReadOrSave(string name, Request? request, HttpContext http, CancellationToken ct)
    {
        var services = http.RequestServices;
        var vms = services.GetRequiredService<IVmRepository>();
        var desired = services.GetRequiredService<IVmDesiredStateSource>();
        var live = services.GetRequiredService<VsCodeWebLive>();
        var vm = await vms.GetAsync(name, ct);
        if (vm is null) return Problems.NotFound("Unknown VM.");
        if (await LifecycleEndpoints.AuthorizeAsync(vm, http, true, ct) is { } denied) return denied;
        if (vm.Kind != VmKind.Primary) return LifecycleEndpoints.Problem("not-a-primary");
        if (request is null)
        {
            var saved = await desired.GetDesiredForAsync(vm, ct);
            var status = await live.StatusAsync(vm, ct);
            return Results.Ok(View(Wanted(saved), status, null));
        }

        if (request.On is not bool on) return CodedProblems.Validation("on", "A boolean is required.");
        if (vm.Deleting) return LifecycleEndpoints.Problem("vm-deleting");
        // Switches of one VM go one after the other: the stored choice is read, written and applied as one step.
        using var turn = await live.SerializeAsync(vm.Name, ct);
        var stored = await desired.GetDesiredForAsync(vm, ct);
        var current = stored?.Desired ?? new VmDesiredState([], new ProvisionSettings());
        var next = current with { Settings = current.Settings with { VsCodeServeWeb = on ? "true" : "false" } };
        if (next != current || stored is null)
            await desired.SetDesiredAsync(vm.Name, new StoredDesiredState(next, ProvisionScript.DesiredHash(next), DateTimeOffset.UtcNow, http.User.Actor(), vm.Created), ct);
        var answer = await live.SwitchAsync(vm, on, ct);
        bool applied = answer.Exit == 0 && answer.State is { } s && s.Active == on;
        CodedProblems.Audit(http, "vm.vscode-web", vm.Owner, target: name, extra: $"on={on}; applied={applied}");
        var reason = applied ? null
            : answer.Problem ?? (answer.Exit == VsCodeWebScript.NotInstalledExit ? "not-installed" : "apply-failed");
        return Results.Ok(View(on, answer, applied) with { Problem = reason });
    }

    /// <summary>The stored choice; on when none is stored, as provisioning installs it by default.</summary>
    private static bool Wanted(StoredDesiredState? stored) => stored?.Desired.Settings.VsCodeServeWeb is not "false";

    private static VmVsCodeWebResponse View(bool wanted, VsCodeWebLive.Answer answer, bool? applied) =>
        new(wanted, answer.State?.Installed, answer.State?.Active, applied, answer.State is null ? answer.Problem : null, answer.Port ?? VsCodeWebScript.DefaultPort);
}
