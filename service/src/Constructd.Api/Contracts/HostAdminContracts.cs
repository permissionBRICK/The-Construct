using Constructd.Core.Domain;
namespace Constructd.Api.Contracts;

public sealed record EffectiveAllowanceResponse(int MaxPrimaries, bool AllowChildCreation, int MaxRetainedChildren,
    int? CpuBudget, long? RamBudgetBytes, long? StorageBudgetBytes, long? MaxChildLifetimeSeconds,
    bool AllowNeverLifetime, bool AllowSharing, bool AllowHostForwards, AllowanceUsage Usage, int? MaxIdleTimeoutMinutes = null)
{
    public static EffectiveAllowanceResponse From(EffectiveAllowance a, AllowanceUsage usage) => new(a.MaxPrimaries, a.AllowChildCreation,
        a.MaxRetainedChildren, a.CpuBudget, a.RamBudgetBytes, a.StorageBudgetBytes, a.MaxChildLifetimeSeconds, a.AllowNeverLifetime, a.AllowSharing, a.AllowHostForwards, usage, a.MaxIdleTimeoutMinutes);
}
public sealed record UserDetailResponse(string Name, Role Role, bool Enabled, int MaxVms, bool AllowHostForwards, DateTimeOffset Created,
    UserAllowance Allowance, EffectiveAllowanceResponse Effective, UserVmCounts Vms, int Tokens, bool? AllowNested = null, decimal? UsageTokensMonth = null,
    bool AllowHttpsForwards = false);
public sealed record UserVmCounts(int Primaries, int Children);
public sealed record UserUpdateRequest(string? Role = null, bool? Enabled = null, int? MaxVms = null, bool? AllowHostForwards = null,
    bool? AllowHttpsForwards = null)
{
    /// <summary>true or false sets it, null clears it, absent keeps it. A property rather than a parameter
    /// because the OpenAPI schema exporter cannot write a JsonElement default value.</summary>
    public System.Text.Json.JsonElement AllowNested { get; init; }
}
public sealed record VmOverrideRequest(bool? AllowChildCreation = null, int? MaxRetainedChildren = null, long? MaxChildLifetimeSeconds = null,
    bool? AllowNeverLifetime = null, bool? AllowSharing = null);
/// <summary>
/// <c>POST /vms/{name}/token</c>. With <paramref name="Reprovision"/> the token is rotated only once a provision job that hands
/// it to the VM was admitted (no other operation, no maintenance): a refusal leaves the old token working. <paramref name="RequestId"/>
/// makes that request repeatable (a repeat answers the same job and rotates nothing again).
/// </summary>
public sealed record VmTokenRequest(string? Kind = null, bool? Reprovision = null, string? RequestId = null);
public sealed record GuestReportRequest(string? Event, string? Outcome, string? ConstructCommit, DateTimeOffset? At, string? Reporter);
public sealed record LeaseResponse(string Requested, DateTimeOffset? ActivatedAt, DateTimeOffset? ExpiresAt, LeaseState State,
    bool Overdue, long Version, DateTimeOffset? LastAttemptAt, string? LastOutcome);
public sealed record VmReservationsResponse(long RamBytes, int Cpus, long StorageBytes);
public sealed record CurrentOperationResponse(string JobId, string Kind, string? Phase, string? Initiator);
