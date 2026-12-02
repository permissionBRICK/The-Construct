using Constructd.Core.Abstractions;
using Constructd.Core.Domain;

namespace Constructd.Api.Jobs;

/// <summary>
/// A primary's automatic checkpoints (Hyper-V's checkpoint at every start), kept per VM incarnation so a reinstall
/// builds the new VM with the same choice. Only a host whose driver has checkpoints offers it
/// (<see cref="Supported"/>); a Proxmox or external host reports it unsupported and stores nothing.
/// </summary>
public sealed class PrimaryBootSettings(IHostConfigStore config, IHypervisorDriver hypervisor)
{
    public sealed record Setting(DateTimeOffset Created, bool AutomaticCheckpoints);

    private static string Section(Vm vm) => "checkpoints:" + vm.Name.ToLowerInvariant();

    private IVmCheckpointsDriver? Driver => hypervisor.Capabilities.Checkpoints ? hypervisor as IVmCheckpointsDriver : null;

    public bool Supported => Driver is not null;

    public async Task<Setting?> GetAsync(Vm vm, CancellationToken ct)
    {
        var setting = await config.GetAsync<Setting>(Section(vm), ct);
        return setting?.Created == vm.Created ? setting : null;
    }

    /// <summary>What the VM has: the hypervisor's own value, else the stored choice, else off (how the engine creates VMs).</summary>
    public async Task<bool> CurrentAsync(Vm vm, CancellationToken ct)
    {
        if (Driver is not { } driver) return false;
        try { return await driver.GetAutomaticCheckpointsAsync(vm.Name, ct); }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            return (await GetAsync(vm, ct))?.AutomaticCheckpoints ?? false;
        }
    }

    /// <summary>The choice a reinstall creates the VM with: the stored one, off without one or on a host without checkpoints.</summary>
    public async Task<bool> ForCreateAsync(Vm vm, CancellationToken ct) => Supported && ((await GetAsync(vm, ct))?.AutomaticCheckpoints ?? false);

    /// <summary>
    /// Before a reinstall deletes the VM: stores what the VM has now when no choice is stored, so the new VM gets the same
    /// (a VM created with checkpoints, or set in Hyper-V Manager). Never fails the reinstall.
    /// </summary>
    public async Task RememberAsync(Vm vm, CancellationToken ct)
    {
        if (Driver is not { } driver) return;
        try
        {
            var live = await driver.GetAutomaticCheckpointsAsync(vm.Name, ct);
            if ((await GetAsync(vm, ct))?.AutomaticCheckpoints != live)
                await config.SetAsync(Section(vm), new Setting(vm.Created, live), "reinstall", ct);
        }
        catch (Exception ex) when (ex is not OperationCanceledException) { }
    }

    /// <summary>Stores the choice and writes it into the VM at once; Hyper-V takes it in every power state. Callers hold the VM gate.</summary>
    public async Task SaveAsync(Vm vm, bool enabled, string actor, CancellationToken ct)
    {
        var driver = Driver ?? throw new LifecycleException("unsupported-on-host");
        await config.SetAsync(Section(vm), new Setting(vm.Created, enabled), actor, ct);
        await driver.SetAutomaticCheckpointsAsync(vm.Name, enabled, ct);
    }
}
