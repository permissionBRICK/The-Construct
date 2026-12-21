using Constructd.Core.Configuration;

namespace Constructd.Core.Abstractions;

/// <summary>
/// Resolves effective idle policy defaults and limits by combining startup <see cref="IdleOptions"/>,
/// runtime host configuration (<c>idle</c>, <c>userCaps</c>) and an owner's per-user allowance.
/// </summary>
public interface IIdlePolicyResolver
{
    Task<IdleOptions> ResolveHostAsync(CancellationToken ct);

    Task<IdleOptions> ResolveForOwnerAsync(string? owner, CancellationToken ct);
}
