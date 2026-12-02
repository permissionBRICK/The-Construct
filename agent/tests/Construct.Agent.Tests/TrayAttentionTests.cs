using Construct.Agent.Device;

namespace Construct.Agent.Tests;

/// <summary>The tray's attention dot follows what still waits, not only the user's next click.</summary>
public sealed class TrayAttentionTests
{
    [Fact]
    public void A_popped_card_sets_the_dot()
    {
        Assert.True(TrayAttention.AfterPoll(false, true, new TrayPending(1, 0, 0, 0)));
        Assert.True(TrayAttention.AfterPoll(true, true, new TrayPending(0, 0, 1, 0)));
    }

    [Fact]
    public void Nothing_pending_any_more_clears_the_dot_without_a_click()
    {
        Assert.False(TrayAttention.AfterPoll(true, false, new TrayPending(0, 0, 0, 0)));
    }

    [Theory]
    [InlineData(1, 0, 0, 0)]
    [InlineData(0, 1, 0, 0)]
    [InlineData(0, 0, 1, 0)]
    [InlineData(0, 0, 0, 1)]
    public void Something_still_pending_keeps_the_dot(int approvals, int entries, int files, int notices) =>
        Assert.True(TrayAttention.AfterPoll(true, false, new TrayPending(approvals, entries, files, notices)));

    [Fact]
    public void An_engine_out_of_reach_keeps_the_dot_until_it_answers()
    {
        Assert.True(TrayAttention.AfterPoll(true, false, new TrayPending(0, 0, 0, 0, Unreachable: 1)));
        Assert.False(TrayAttention.AfterPoll(true, false, new TrayPending(0, 0, 0, 0, Unreachable: 0)));
    }

    [Fact]
    public void A_poll_never_sets_the_dot_by_itself()
    {
        Assert.False(TrayAttention.AfterPoll(false, false, new TrayPending(3, 1, 1, 1)));
    }
}
