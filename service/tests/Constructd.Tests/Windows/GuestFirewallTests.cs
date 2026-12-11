using Constructd.Api.Hosting;
using Constructd.Fakes;
using Microsoft.Extensions.Logging.Abstractions;

namespace Constructd.Tests.Windows;

public sealed class GuestFirewallTests
{
    [Fact]
    public async Task Rebinds_only_on_start_or_adapter_change_and_retries_failures()
    {
        var runner = new RecordingProcessRunner();
        var worker = new GuestFirewall(new() { ListenUrl = "https://localhost:8246" }, runner, NullLogger<GuestFirewall>.Instance);
        var first = Guid.NewGuid().ToString();
        var second = Guid.NewGuid().ToString();
        await worker.RefreshAsync(null, default);
        await worker.RefreshAsync(first, default);
        await worker.RefreshAsync(first, default);
        Assert.Single(runner.Calls);
        runner.Respond(new Constructd.Core.Abstractions.ProcessResult(1, "", "", false));
        await Assert.ThrowsAsync<InvalidOperationException>(() => worker.RefreshAsync(second, default));
        await worker.RefreshAsync(second, default);
        Assert.Equal(3, runner.Calls.Count);
        var command = runner[2].Arguments.Last();
        Assert.Contains(second, command, StringComparison.Ordinal);
        Assert.Contains("-LocalPort 8246 -InterfaceAlias $nic.Name", command, StringComparison.Ordinal);
        Assert.DoesNotContain("ConstructEngineLan", command, StringComparison.Ordinal);
    }
}
