using Constructd.Core.Abstractions;
using Constructd.Core.Domain;

namespace Constructd.Api.Jobs;

/// <summary>
/// The disk size a primary gets at its next reinstall (the old clients' <c>-VmDiskGB</c> of a reinstall), kept per VM
/// incarnation. A disk is created at its size and never resized in place, so the choice waits for the reinstall, which
/// writes it onto the VM's record when it builds the new VM.
/// </summary>
public sealed class PrimaryDiskSettings(IHostConfigStore config, IDelegationPolicy policy, IVmRepository vms)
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
