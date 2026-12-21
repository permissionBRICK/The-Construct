using Constructd.Core.Configuration;
using Constructd.Core.Domain;
using Constructd.Core.Logic;

namespace Constructd.Tests.Core;

public class IdlePolicyRulesTests
{
    private static IdleOptions Options(int cap = 0, bool force = false, int defaultTimeout = 120) => new()
    {
        MaxTimeoutMinutes = cap,
        ForceEnabled = force,
        DefaultTimeoutMinutes = defaultTimeout,
        DefaultAction = IdleAction.Save,
    };

    [Fact]
    public void Without_a_cap_the_user_policy_is_kept()
    {
        var policy = new IdlePolicy(600, IdleAction.Shutdown);

        Assert.Equal(policy, IdlePolicyRules.Clamp(policy, Options()));
    }

    [Fact]
    public void A_timeout_above_the_cap_is_lowered()
    {
        var clamped = IdlePolicyRules.Clamp(new IdlePolicy(600, IdleAction.Save), Options(cap: 60));

        Assert.Equal(60, clamped.TimeoutMinutes);
        Assert.Equal(IdleAction.Save, clamped.Action);
    }

    [Fact]
    public void A_timeout_below_the_cap_is_untouched()
    {
        var clamped = IdlePolicyRules.Clamp(new IdlePolicy(30, IdleAction.Save), Options(cap: 60));

        Assert.Equal(30, clamped.TimeoutMinutes);
    }

    [Fact]
    public void A_finite_cap_forbids_off_and_only_unlimited_allows_off()
    {
        var off = new IdlePolicy(0, IdleAction.Off);

        Assert.Equal(off, IdlePolicyRules.Clamp(off, Options(cap: 0)));

        var capped = IdlePolicyRules.Clamp(off, Options(cap: 60));
        Assert.Equal(60, capped.TimeoutMinutes);
        Assert.Equal(IdleAction.Save, capped.Action);
        Assert.True(IdlePolicyRules.IsForced(Options(cap: 60)));
        Assert.False(IdlePolicyRules.IsForced(Options(cap: 0)));
    }

    [Fact]
    public void Resolve_combines_host_idle_user_allowance_and_hard_caps()
    {
        var startup = Options();
        var host = new IdleConfig(DefaultTimeoutMinutes: 120, DefaultAction: IdleAction.Save, MaxTimeoutMinutes: 60);

        // User inherits host limit -> 60 min max, Never forbidden, new VMs default to 60 min.
        var inherited = IdlePolicyRules.ResolveEffectiveOptions(startup, host, null, null);
        Assert.Equal(60, inherited.MaxTimeoutMinutes);
        Assert.True(inherited.ForceEnabled);
        Assert.Equal(new IdlePolicy(60, IdleAction.Save), IdlePolicyRules.Default(inherited));

        // User explicitly set to -1 (unlimited) -> Never allowed, new VMs get host default (120 min).
        var unlimited = IdlePolicyRules.ResolveEffectiveOptions(startup, host, null, UserAllowance.UnlimitedIdleTimeout);
        Assert.Equal(0, unlimited.MaxTimeoutMinutes);
        Assert.False(unlimited.ForceEnabled);
        Assert.Equal(new IdlePolicy(120, IdleAction.Save), IdlePolicyRules.Default(unlimited));
        Assert.Equal(IdlePolicy.Disabled, IdlePolicyRules.Clamp(IdlePolicy.Disabled, unlimited));

        // User explicitly set to 30 min -> capped at 30, new VMs default to 30.
        var tighter = IdlePolicyRules.ResolveEffectiveOptions(startup, host, null, 30);
        Assert.Equal(30, tighter.MaxTimeoutMinutes);
        Assert.True(tighter.ForceEnabled);
        Assert.Equal(new IdlePolicy(30, IdleAction.Save), IdlePolicyRules.Default(tighter));

        // User explicitly set to 240 min -> capped at 240, new VMs default to 240.
        var looser = IdlePolicyRules.ResolveEffectiveOptions(startup, host, null, 240);
        Assert.Equal(240, looser.MaxTimeoutMinutes);
        Assert.True(looser.ForceEnabled);
        Assert.Equal(new IdlePolicy(240, IdleAction.Save), IdlePolicyRules.Default(looser));

        // Hard host cap (90 min) overrides unlimited (-1) and looser (240), preserves tighter (30).
        var hardCap = new UserCapsConfig(null, null, null, null, null, null, null, MaxIdleTimeoutMinutes: 90);
        var cappedUnlimited = IdlePolicyRules.ResolveEffectiveOptions(startup, host, hardCap, UserAllowance.UnlimitedIdleTimeout);
        Assert.Equal(90, cappedUnlimited.MaxTimeoutMinutes);
        Assert.True(cappedUnlimited.ForceEnabled);
        var cappedLooser = IdlePolicyRules.ResolveEffectiveOptions(startup, host, hardCap, 240);
        Assert.Equal(90, cappedLooser.MaxTimeoutMinutes);
        var cappedTighter = IdlePolicyRules.ResolveEffectiveOptions(startup, host, hardCap, 30);
        Assert.Equal(30, cappedTighter.MaxTimeoutMinutes);

        // Host default action Off with no cap -> new VMs default to Never (Disabled).
        var hostNever = new IdleConfig(DefaultTimeoutMinutes: 120, DefaultAction: IdleAction.Off, MaxTimeoutMinutes: null);
        var neverDefault = IdlePolicyRules.ResolveEffectiveOptions(startup, hostNever, null, null);
        Assert.Equal(IdlePolicy.Disabled, IdlePolicyRules.Default(neverDefault));
    }

    [Fact]
    public void Forcing_without_a_cap_falls_back_to_the_default_timeout()
    {
        var forced = IdlePolicyRules.Clamp(new IdlePolicy(0, IdleAction.Off), Options(force: true, defaultTimeout: 45));

        Assert.Equal(45, forced.TimeoutMinutes);
        Assert.Equal(IdleAction.Save, forced.Action);
    }

    [Fact]
    public void Negative_timeouts_normalize_to_off()
    {
        var clamped = IdlePolicyRules.Clamp(new IdlePolicy(-5, IdleAction.Save), Options());

        Assert.Equal(0, clamped.TimeoutMinutes);
        Assert.True(clamped.IsDisabled);
    }

    [Fact]
    public void The_service_default_is_clamped_too()
    {
        var policy = IdlePolicyRules.Default(Options(cap: 30, defaultTimeout: 120));

        Assert.Equal(30, policy.TimeoutMinutes);
    }

    [Fact]
    public void Would_clamp_reports_whether_the_request_survives_unchanged()
    {
        Assert.True(IdlePolicyRules.WouldClamp(new IdlePolicy(600, IdleAction.Save), Options(cap: 60)));
        Assert.False(IdlePolicyRules.WouldClamp(new IdlePolicy(30, IdleAction.Save), Options(cap: 60)));
    }
}
