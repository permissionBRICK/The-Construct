using Constructd.Core.Abstractions;
using Constructd.Core.Configuration;
using Constructd.Core.Domain;
using Constructd.Core.Logic;

namespace Constructd.Core.Services;

/// <summary>Runtime resolver for host-wide and per-user idle policy defaults and caps.</summary>
public sealed class IdlePolicyResolver(IHostConfigStore config, IUserStore users, ConstructdOptions options) : IIdlePolicyResolver
{
    public Task<IdleOptions> ResolveHostAsync(CancellationToken ct) => ResolveForOwnerAsync(null, ct);

    public async Task<IdleOptions> ResolveForOwnerAsync(string? owner, CancellationToken ct)
    {
        var hostIdle = await config.GetAsync<IdleConfig>("idle", ct).ConfigureAwait(false);
        var caps = await config.GetAsync<UserCapsConfig>("userCaps", ct).ConfigureAwait(false);
        int? userLimit = null;
        if (!string.IsNullOrWhiteSpace(owner) && await users.GetAsync(owner, ct).ConfigureAwait(false) is { } user)
        {
            userLimit = user.Allowance?.MaxIdleTimeoutMinutes;
        }

        return IdlePolicyRules.ResolveEffectiveOptions(options.Idle, hostIdle, caps, userLimit);
    }
}
