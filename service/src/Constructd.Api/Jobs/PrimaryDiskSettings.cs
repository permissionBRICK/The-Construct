using Constructd.Core.Abstractions;
using Constructd.Core.Domain;
using Constructd.Core.Logic;

namespace Constructd.Api.Jobs;

/// <summary>
/// The disk size a primary gets at its next reinstall (the old clients' <c>-VmDiskGB</c> of a reinstall), kept per VM
/// incarnation. A disk is created at its size and never resized in place, so the choice waits for the reinstall, which
/// writes it onto the VM's record when it builds the new VM.
/// </summary>
public sealed class PrimaryDiskSettings(IHostConfigStore config, IDelegationPolicy policy, IVmRepository vms, ICapacityLedger capacity)
{
    public const int MinDiskGb = 8;
    public const int MaxDiskGb = 8192;

    public sealed record Setting(DateTimeOffset Created, int DiskGb);

    private static string Section(Vm vm) => "primary-disk:" + vm.Name.ToLowerInvariant();

    public async Task<Setting?> GetAsync(Vm vm, CancellationToken ct)
    {
        var setting = await config.GetAsync<Setting>(Section(vm), ct);
        return setting?.Created == vm.Created ? setting : null;
    }

    /// <summary>The size the next reinstall builds the disk with.</summary>
    public async Task<int> DesiredAsync(Vm vm, CancellationToken ct) => (await GetAsync(vm, ct))?.DiskGb ?? vm.DiskGb;

    /// <summary>
    /// The largest disk the owner's storage budget leaves for this VM: the budget less the disks of the owner's other VMs,
    /// at most <see cref="MaxDiskGb"/>; <see cref="MaxDiskGb"/> without a budget.
    /// </summary>
    public async Task<int> MaximumAsync(Vm vm, CancellationToken ct)
    {
        var allowance = await policy.ResolveAsync(vm.Owner, null, ct);
        if (allowance.StorageBudgetBytes is not long budget) return MaxDiskGb;
        var others = (await vms.ListAsync(vm.Owner, ct)).Where(v => !string.Equals(v.Name, vm.Name, StringComparison.OrdinalIgnoreCase)).Sum(v => (long)v.DiskGb);
        return (int)Math.Clamp(budget / (1L << 30) - others, 0, MaxDiskGb);
    }

    public Task SaveAsync(Vm vm, int diskGb, string actor, CancellationToken ct) =>
        config.SetAsync(Section(vm), new Setting(vm.Created, diskGb), actor, ct);

    /// <summary>
    /// Before a reinstall deletes the VM: a disk chosen larger than the VM has now is checked again against the owner's
    /// storage budget as it is now (other VMs may have taken it since the size was saved), and the growth is reserved in
    /// the capacity ledger like any other allocation (the host's volume, the owner's budget), so it is still there when the
    /// new VM is built. The reservation ids, none when the disk does not grow; release them once the VM is built
    /// (<see cref="ReleaseGrowthAsync"/>), when reconciliation accounts the new disk itself.
    /// Throws <see cref="LifecycleException"/> (<c>storage-allowance-exceeded</c>, <c>capacity-exhausted</c>, <c>capacity-unavailable</c>).
    /// </summary>
    public async Task<IReadOnlyList<string>> ReserveGrowthAsync(Vm vm, string operationId, CancellationToken ct)
    {
        var desired = await DesiredAsync(vm, ct);
        if (desired <= vm.DiskGb) return [];
        if (desired > await MaximumAsync(vm, ct)) throw new LifecycleException("storage-allowance-exceeded");
        var snapshot = await capacity.SnapshotAsync(false, ct);
        var volume = snapshot.Reservations.FirstOrDefault(r => r.Resource == ReservationResource.Storage && Ownership.SameName(r.VmName, vm.Name)
            && r.Artifact?.StartsWith("disk:", StringComparison.OrdinalIgnoreCase) == true)?.Volume ?? "unknown";
        var artifact = "disk-growth:" + vm.Name.ToLowerInvariant();
        // An earlier attempt's growth row (the engine stopped mid-run): this run, under the same VM gate, takes its place.
        var stale = snapshot.Reservations.Where(r => r.Resource == ReservationResource.Storage && string.Equals(r.Artifact, artifact, StringComparison.OrdinalIgnoreCase))
            .Select(r => r.Id).ToArray();
        if (stale.Length > 0) await capacity.ReleaseAsync(stale, VmState.Absent, "reinstall-retry", ct);
        var growth = (long)(desired - vm.DiskGb) << 30;
        var decision = await capacity.TryReserveAsync(new ReservationRequest(vm.Owner, vm.Name, operationId,
            [new ReservationLine(ReservationResource.Storage, growth, artifact, volume)], TimeSpan.FromHours(12)), ct);
        if (!decision.Allowed)
            throw new LifecycleException(decision.Reason == "inventory-incomplete" ? "capacity-unavailable"
                : decision.Scope == "user" ? "storage-allowance-exceeded" : "capacity-exhausted");
        return decision.ReservationIds;
    }

    /// <summary>Ends a growth reservation of <see cref="ReserveGrowthAsync"/>; never fails the caller.</summary>
    public async Task ReleaseGrowthAsync(IReadOnlyList<string> ids, string reason)
    {
        if (ids.Count == 0) return;
        // The growth row names no file: its artifact is always absent, which is what releases a storage row.
        try { await capacity.ReleaseAsync(ids, VmState.Absent, reason, CancellationToken.None); }
        catch (Exception ex) when (ex is not OperationCanceledException) { /* pending rows expire on their own */ }
    }

    /// <summary>For the reinstall's create: the VM's record with the chosen size, written when it differs. Callers hold the VM gate.</summary>
    public async Task<Vm> ApplyForCreateAsync(Vm vm, CancellationToken ct)
    {
        var desired = await DesiredAsync(vm, ct);
        if (desired == vm.DiskGb) return vm;
        var updated = vm with { DiskGb = desired };
        if (!await vms.UpdateAsync(updated, ct)) throw new LifecycleException("vm-deleting");
        return await vms.GetAsync(vm.Name, ct) ?? throw new LifecycleException("vm-deleting");
    }
}
