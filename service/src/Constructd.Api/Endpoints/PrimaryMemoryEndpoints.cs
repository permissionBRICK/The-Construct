using Constructd.Api.Contracts;
using Constructd.Api.Auth;
using Constructd.Api.Infrastructure;
using Constructd.Api.Jobs;
using Constructd.Core.Abstractions;
using Constructd.Core.Domain;

namespace Constructd.Api.Endpoints;

public static class PrimaryMemoryEndpoints
{
    public sealed record Request(int RamGb);
    public static RouteGroupBuilder MapPrimaryMemoryEndpoints(this RouteGroupBuilder api)
    {
        api.MapGet("/vms/{name}/memory", (string name, HttpContext http, CancellationToken ct) => ReadOrSave(name, null, http, ct))
            .RequireAuthorization(Policies.User).Produces<VmMemoryResponse>().WithName("GetVmMemory");
        api.MapPut("/vms/{name}/memory", (string name, Request request, HttpContext http, CancellationToken ct) => ReadOrSave(name, request, http, ct))
            .RequireAuthorization(Policies.User).Audited("vm.memory").Produces<VmMemoryResponse>().WithName("SetVmMemory");
        return api;
    }

    private static async Task<IResult> ReadOrSave(string name, Request? request, HttpContext http, CancellationToken ct)
    {
        var services = http.RequestServices;
        var vms = services.GetRequiredService<IVmRepository>();
        var vm = await vms.GetAsync(name, ct);
        if (vm is null) return Problems.NotFound("Unknown VM.");
        if (await LifecycleEndpoints.AuthorizeAsync(vm, http, true, ct) is { } denied) return denied;
        if (vm.Kind != VmKind.Primary) return LifecycleEndpoints.Problem("not-a-primary");
        if (request is null)
        {
            var settings = services.GetRequiredService<PrimaryMemorySettings>();
            var desired = (await settings.GetAsync(vm, ct))?.RamGb ?? vm.RamGb;
            PrimaryMemorySettings.Limits? limits = null;
            IReadOnlyList<string> warnings;
            try { limits = await settings.LimitsAsync(vm.Owner, vm, ct, refresh: false); warnings = limits.Warnings; }
            catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
            catch (Exception ex)
            {
                services.GetRequiredService<ILoggerFactory>().CreateLogger(nameof(PrimaryMemoryEndpoints))
                    .LogWarning(ex, "RAM limits unavailable while reading settings for {VmName}", vm.Name);
                warnings = ["capacity-unavailable"];
            }
            return Results.Ok(new VmMemoryResponse(vm.RamGb, desired, desired != vm.RamGb,
                limits?.MaximumRamGb, limits?.RecommendedRamGb, warnings, "next-stop-start"));
        }
        await using var gate = await PrimaryOperationGate.AcquireAsync(services.GetRequiredService<IVmOperationGate>(), name, http.TraceIdentifier, ct);
        if (gate is null) return LifecycleEndpoints.Busy(vm.CurrentJobId);
        vm = await vms.GetAsync(name, ct);
        if (vm is null) return Problems.NotFound("Unknown VM.");
        if (await LifecycleEndpoints.AuthorizeAsync(vm, http, true, ct) is { } refused) return refused;
        if (vm.Kind != VmKind.Primary) return LifecycleEndpoints.Problem("not-a-primary");
        if (await LifecycleEndpoints.LiveAsync(vm, services, ct)) return LifecycleEndpoints.Busy(vm.CurrentJobId);
        if (request is not null && (await services.GetRequiredService<IOperationKeyStore>().ListInFlightAsync(vm.Name, ct)).Any())
            return LifecycleEndpoints.Problem("operation-in-progress");
        try
        {
            var settings = services.GetRequiredService<PrimaryMemorySettings>();
            var limits = await settings.LimitsAsync(vm.Owner, vm, ct);
            if (request is not null)
            {
                // Lowering RAM only reduces demand, so values at or below the VM's current size are always allowed
                // even when the host currently has less free RAM (for instance while a VM is saved).
                var allowedMax = Math.Max(limits.MaximumRamGb, vm.RamGb);
                if (request.RamGb < 1 || request.RamGb > allowedMax)
                {
                    var message = request.RamGb < 1
                        ? "RAM (GB) must be at least 1."
                        : limits.CappedByHost
                            ? limits.MaximumRamGb < vm.RamGb
                                ? $"RAM (GB) must be between 1 and {vm.RamGb} (host currently has {limits.MaximumRamGb} GB free after headroom; lowering below current RAM is allowed)."
                                : $"RAM (GB) must be between 1 and {limits.MaximumRamGb} (limited by the host's current free memory)."
                            : limits.MaximumRamGb < vm.RamGb
                                ? $"RAM (GB) must be between 1 and {vm.RamGb} (this owner's allowance has {limits.MaximumRamGb} GB available; lowering below current RAM is allowed)."
                                : $"RAM (GB) must be between 1 and {limits.MaximumRamGb} (limited by this owner's memory allowance).";
                    return CodedProblems.Validation("ramGb", message);
                }
                await settings.SaveAsync(vm, request.RamGb, http.User.Actor(), ct);
                vm = await settings.ApplyAsync(vm,
                    await services.GetRequiredService<IHypervisorDriver>().GetStateAsync(vm.Name, ct), ct, limits);
                CodedProblems.Audit(http, "vm.memory", vm.Owner, target: name, extra: "ramGb=" + request.RamGb);
            }
            var desired = (await settings.GetAsync(vm, ct))?.RamGb ?? vm.RamGb;
            return Results.Ok(new VmMemoryResponse(vm.RamGb, desired, desired != vm.RamGb,
                limits.MaximumRamGb, limits.RecommendedRamGb, limits.Warnings, "next-stop-start"));
        }
        catch (LifecycleException ex) { return LifecycleEndpoints.Problem(ex.Code); }
    }
}
