using Constructd.Core.Configuration;
using Constructd.Core.Domain;

namespace Constructd.Core.Logic;

/// <summary>
/// The admin-vs-user split of plan §4.7: the user sets their own VM's policy, the admin sets the
/// service-wide default and an optional cap. Clamping is applied when a policy is stored AND again
/// when it is evaluated, so lowering the cap takes effect on VMs that were configured earlier.
/// </summary>
public static class IdlePolicyRules
{
    /// <summary>
    /// True when idling cannot be switched off: either a finite cap is active (<see cref="IdleOptions.MaxTimeoutMinutes"/> &gt; 0)
    /// or <see cref="IdleOptions.ForceEnabled"/> is set.
    /// </summary>
    public static bool IsForced(IdleOptions options)
    {
        ArgumentNullException.ThrowIfNull(options);
        return options.ForceEnabled || options.MaxTimeoutMinutes > 0;
    }

    /// <summary>
    /// Combines startup <paramref name="startup"/> options, optional stored host <paramref name="hostIdle"/> config,
    /// hard host <paramref name="caps"/> and an optional per-user <paramref name="userMaxIdleTimeoutMinutes"/>
    /// (<c>null</c> = inherit host, <see cref="UserAllowance.UnlimitedIdleTimeout"/> = no limit, positive = user limit and default).
    /// </summary>
    public static IdleOptions ResolveEffectiveOptions(
        IdleOptions startup,
        IdleConfig? hostIdle,
        UserCapsConfig? caps,
        int? userMaxIdleTimeoutMinutes)
    {
        ArgumentNullException.ThrowIfNull(startup);

        var defaultTimeout = hostIdle?.DefaultTimeoutMinutes ?? startup.DefaultTimeoutMinutes;
        var defaultAction = hostIdle?.DefaultAction ?? startup.DefaultAction;
        int? hostMax = hostIdle is not null
            ? hostIdle.MaxTimeoutMinutes
            : startup.MaxTimeoutMinutes > 0 ? startup.MaxTimeoutMinutes : null;
        var legacyForce = hostIdle is null && startup.ForceEnabled;

        int? effectiveMax;
        if (userMaxIdleTimeoutMinutes == UserAllowance.UnlimitedIdleTimeout)
        {
            effectiveMax = null;
            legacyForce = false;
        }
        else if (userMaxIdleTimeoutMinutes is > 0)
        {
            effectiveMax = userMaxIdleTimeoutMinutes.Value;
            defaultTimeout = userMaxIdleTimeoutMinutes.Value;
            if (defaultAction == IdleAction.Off) defaultAction = IdleAction.Save;
        }
        else
        {
            effectiveMax = hostMax;
        }

        if (caps?.MaxIdleTimeoutMinutes is > 0)
        {
            effectiveMax = effectiveMax is int current
                ? Math.Min(current, caps.MaxIdleTimeoutMinutes.Value)
                : caps.MaxIdleTimeoutMinutes.Value;
        }

        var maxMinutes = effectiveMax ?? 0;
        return new IdleOptions
        {
            SchedulerEnabled = startup.SchedulerEnabled,
            TickSeconds = startup.TickSeconds,
            DefaultTimeoutMinutes = defaultTimeout,
            DefaultAction = defaultAction,
            MaxTimeoutMinutes = maxMinutes,
            ForceEnabled = maxMinutes > 0 || legacyForce,
            ReportIntervalMinutes = startup.ReportIntervalMinutes,
            MissingReportGraceMultiple = startup.MissingReportGraceMultiple,
        };
    }

    public static IdlePolicy Default(IdleOptions options)
    {
        ArgumentNullException.ThrowIfNull(options);
        var initial = options.DefaultAction == IdleAction.Off
            ? IdlePolicy.Disabled
            : new IdlePolicy(options.DefaultTimeoutMinutes, options.DefaultAction);
        return Clamp(initial, options);
    }

    /// <summary>
    /// Applies the admin/user cap to a user-supplied policy:
    /// <list type="bullet">
    /// <item>a timeout above <see cref="IdleOptions.MaxTimeoutMinutes"/> is lowered to the cap;</item>
    /// <item>whenever a finite cap is set (or <see cref="IdleOptions.ForceEnabled"/> is true), "off" (timeout 0 or action off)
    /// is replaced by the capped default, so a user cannot opt out of idling entirely;</item>
    /// <item>negative timeouts are normalized to 0 ("off").</item>
    /// </list>
    /// </summary>
    public static IdlePolicy Clamp(IdlePolicy policy, IdleOptions options)
    {
        ArgumentNullException.ThrowIfNull(policy);
        ArgumentNullException.ThrowIfNull(options);

        var timeout = Math.Max(0, policy.TimeoutMinutes);
        var action = policy.Action;
        var cap = options.MaxTimeoutMinutes;

        if (IsForced(options))
        {
            if (action == IdleAction.Off)
            {
                action = options.DefaultAction == IdleAction.Off ? IdleAction.Save : options.DefaultAction;
            }

            if (timeout <= 0)
            {
                timeout = cap > 0 ? cap : Math.Max(1, options.DefaultTimeoutMinutes);
            }
        }

        if (cap > 0 && timeout > cap)
        {
            timeout = cap;
        }

        return timeout == policy.TimeoutMinutes && action == policy.Action
            ? policy
            : new IdlePolicy(timeout, action);
    }

    /// <summary>True when clamping would change the requested policy (surfaced on the API response).</summary>
    public static bool WouldClamp(IdlePolicy policy, IdleOptions options) =>
        !Equals(Clamp(policy, options), policy);
}
