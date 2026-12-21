namespace Constructd.Core.Domain;

/// <summary>
/// Stored per user; every field null = "use host defaults".
/// For <paramref name="MaxIdleTimeoutMinutes"/>: null inherits the host idle limit, <see cref="UnlimitedIdleTimeout"/>
/// (<c>-1</c>) grants no limit (allowing Never unless a host cap restricts it), and a positive integer caps this
/// user's VMs to at most that many minutes (and serves as the default timeout for their new VMs).
/// </summary>
public sealed record UserAllowance(
    bool? AllowChildCreation,
    int? MaxRetainedChildren,
    int? CpuBudget,
    long? RamBudgetBytes,
    long? StorageBudgetBytes,
    long? MaxChildLifetimeSeconds,
    bool? AllowNeverLifetime,
    bool? AllowSharing,
    int? MaxIdleTimeoutMinutes = null)
{
    /// <summary>Sentinel value for <see cref="MaxIdleTimeoutMinutes"/> meaning no idle timeout limit (Never allowed).</summary>
    public const int UnlimitedIdleTimeout = -1;

    public static UserAllowance Unset { get; } = new(null, null, null, null, null, null, null, null, null);
}

/// <summary>Per-primary restriction (restrict-only: the effective value is the minimum of override and user value).</summary>
public sealed record VmOverride(
    string VmName,
    bool? AllowChildCreation,
    int? MaxRetainedChildren,
    long? MaxChildLifetimeSeconds,
    bool? AllowNeverLifetime,
    bool? AllowSharing,
    DateTimeOffset UpdatedAt);

/// <summary>Resolved, non-nullable view for one owner (+ optional parent override).</summary>
public sealed record EffectiveAllowance(
    int MaxPrimaries,
    bool AllowChildCreation,
    int MaxRetainedChildren,
    int? CpuBudget,
    long? RamBudgetBytes,
    long? StorageBudgetBytes,
    long? MaxChildLifetimeSeconds,
    bool AllowNeverLifetime,
    bool AllowSharing,
    bool AllowHostForwards,
    int? MaxIdleTimeoutMinutes = null);

public sealed record AllowanceUsage(int Primaries, int Children, int Cpus, long RamBytes, long StorageBytes);
