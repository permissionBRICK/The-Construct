using Constructd.Api.Auth;
using Constructd.Api.Contracts;
using Constructd.Api.Infrastructure;
using Constructd.Api.Jobs;
using Constructd.Core.Abstractions;
using Constructd.Core.Configuration;
using Constructd.Core.Domain;
using Constructd.Core.Logic;

namespace Constructd.Api.Endpoints;

/// <summary>
/// <c>GET/PUT /vms/{name}/boot</c>: a primary's automatic checkpoints, and whether a host boot brings it back
/// (which follows its idle policy: a VM that never idles starts with the host). Owner or admin, primaries only.
/// </summary>
public static class PrimaryBootEndpoints
{
    public sealed record Request(bool? AutomaticCheckpoints);

    public static RouteGroupBuilder MapPrimaryBootEndpoints(this RouteGroupBuilder api)
    {
        api.MapGet("/vms/{name}/boot", (string name, HttpContext http, CancellationToken ct) => ReadOrSave(name, null, http, ct))
            .RequireAuthorization(Policies.User).Produces<VmBootResponse>().WithName("GetVmBoot");
        api.MapPut("/vms/{name}/boot", (string name, Request request, HttpContext http, CancellationToken ct) => ReadOrSave(name, request, http, ct))
            .RequireAuthorization(Policies.User).Audited("vm.boot").Produces<VmBootResponse>().WithName("SetVmBoot");
        return api;
    }

    private static async Task<IResult> ReadOrSave(string name, Request? request, HttpContext http, CancellationToken ct)
    {
        var services = http.RequestServices;
        var vms = services.GetRequiredService<IVmRepository>();
        var settings = services.GetRequiredService<PrimaryBootSettings>();
        var idleResolver = services.GetRequiredService<IIdlePolicyResolver>();
        var vm = await vms.GetAsync(name, ct);
        if (vm is null) return Problems.NotFound("Unknown VM.");
        if (await LifecycleEndpoints.AuthorizeAsync(vm, http, true, ct) is { } denied) return denied;
        if (vm.Kind != VmKind.Primary) return LifecycleEndpoints.Problem("not-a-primary");
        async Task<IResult> Read(Vm current) => Results.Ok(new VmBootResponse(settings.Supported,
            await settings.CurrentAsync(current, ct),
            HostStartRules.StartsWithHost(current, await idleResolver.ResolveForOwnerAsync(current.Owner, ct)),
            "idle-policy"));
        if (request is null) return await Read(vm);
        if (request.AutomaticCheckpoints is not bool enabled) return CodedProblems.Validation("automaticCheckpoints", "A boolean is required.");
        if (!settings.Supported) return LifecycleEndpoints.Problem("unsupported-on-host");
        await using var gate = await PrimaryOperationGate.AcquireAsync(services.GetRequiredService<IVmOperationGate>(), name, http.TraceIdentifier, ct);
        if (gate is null) return LifecycleEndpoints.Busy(vm.CurrentJobId);
        vm = await vms.GetAsync(name, ct);
        if (vm is null) return Problems.NotFound("Unknown VM.");
        if (await LifecycleEndpoints.AuthorizeAsync(vm, http, true, ct) is { } refused) return refused;
        if (vm.Deleting) return LifecycleEndpoints.Problem("vm-deleting");
        try { await settings.SaveAsync(vm, enabled, http.User.Actor(), ct); }
        catch (LifecycleException ex) { return LifecycleEndpoints.Problem(ex.Code); }
        CodedProblems.Audit(http, "vm.boot", vm.Owner, target: name, extra: "automaticCheckpoints=" + enabled);
        return await Read(vm);
    }
}
