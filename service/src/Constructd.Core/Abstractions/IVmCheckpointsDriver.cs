namespace Constructd.Core.Abstractions;

/// <summary>
/// A hypervisor's automatic checkpoints (Hyper-V's snapshot at every start). Only a driver whose
/// <see cref="DriverCapabilities.Checkpoints"/> is set implements it; any other host has no such policy.
/// </summary>
public interface IVmCheckpointsDriver
{
    Task<bool> GetAutomaticCheckpointsAsync(string name, CancellationToken ct);

    /// <summary>Takes effect in every power state; written only when it differs.</summary>
    Task SetAutomaticCheckpointsAsync(string name, bool enabled, CancellationToken ct);
}
