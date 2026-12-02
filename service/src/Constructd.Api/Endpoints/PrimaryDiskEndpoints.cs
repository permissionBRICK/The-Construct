using Constructd.Api.Auth;
using Constructd.Api.Contracts;
using Constructd.Api.Infrastructure;
using Constructd.Api.Jobs;
using Constructd.Core.Abstractions;
using Constructd.Core.Domain;

namespace Constructd.Api.Endpoints;

/// <summary>
/// <c>GET/PUT /vms/{name}/disk</c>: the disk size a primary gets at its next reinstall, checked against the owner's
/// storage budget. Owner or admin, primaries only.
/// </summary>
public static class PrimaryDiskEndpoints
{
    public sealed record Request(int? DiskGb);

    public static RouteGroupBuilder MapPrimaryDiskEndpoints(this RouteGroupBuilder api)
    {
        api.MapGet("/vms/{name}/disk", (string name, HttpContext http, CancellationToken ct) => ReadOrSave(name, null, http, ct))
            .RequireAuthorization(Policies.User).Produces<VmDiskResponse>().WithName("GetVmDisk");
        api.MapPut("/vms/{name}/disk", (string name, Request request, HttpContext http, CancellationToken ct) => ReadOrSave(name, request, http, ct))
            .RequireAuthorization(Policies.User).Audited("vm.disk").Produces<VmDiskResponse>().WithName("SetVmDisk");
        return api;
    }

    private static async Task<IResult> ReadOrSave(string name, Request? request, HttpContext http, CancellationToken ct)
    {
        var services = http.RequestServices;
        var vms = services.GetRequiredService<IVmRepository>();
        var settings = services.GetRequiredService<PrimaryDiskSettings>();
        var vm = await vms.GetAsync(name, ct);
        if (vm is null) return Problems.NotFound("Unknown VM.");
        if (await LifecycleEndpoints.AuthorizeAsync(vm, http, true, ct) is { } denied) return denied;
        if (vm.Kind != VmKind.Primary) return LifecycleEndpoints.Problem("not-a-primary");
        async Task<IResult> Read(Vm current)
        {
            var desired = await settings.DesiredAsync(current, ct);
            return Results.Ok(new VmDiskResponse(current.DiskGb, desired, desired != current.DiskGb, PrimaryDiskSettings.MinDiskGb,
                await settings.MaximumAsync(current, ct), "next-reinstall"));
        }
        if (request is null) return await Read(vm);
        if (request.DiskGb is not int diskGb) return CodedProblems.Validation("diskGb", "A whole number of GB is required.");
        await using var gate = await PrimaryOperationGate.AcquireAsync(services.GetRequiredService<IVmOperationGate>(), name, http.TraceIdentifier, ct);
        if (gate is null) return LifecycleEndpoints.Busy(vm.CurrentJobId);
        vm = await vms.GetAsync(name, ct);
        if (vm is null) return Problems.NotFound("Unknown VM.");
        if (await LifecycleEndpoints.AuthorizeAsync(vm, http, true, ct) is { } refused) return refused;
        if (vm.Deleting) return LifecycleEndpoints.Problem("vm-deleting");
        var maximum = await settings.MaximumAsync(vm, ct);
        if (diskGb < PrimaryDiskSettings.MinDiskGb || diskGb > maximum)
            return CodedProblems.Validation("diskGb", $"The disk (GB) must be between {PrimaryDiskSettings.MinDiskGb} and {maximum} for this VM's owner.");
        await settings.SaveAsync(vm, diskGb, http.User.Actor(), ct);
        CodedProblems.Audit(http, "vm.disk", vm.Owner, target: name, extra: "diskGb=" + diskGb);
        return await Read(vm);
    }
}
