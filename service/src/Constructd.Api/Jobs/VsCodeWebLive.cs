using Constructd.Core.Abstractions;
using Constructd.Core.Domain;
using Constructd.Core.Logic;

namespace Constructd.Api.Jobs;

/// <summary>
/// VS Code web (<c>code serve-web</c>, port 8000) on a running primary, read and switched at once over the engine's SSH
/// with the fixed scripts of <see cref="VsCodeWebScript"/>. A VM that is off, or cannot be reached, reports nothing live.
/// </summary>
public sealed class VsCodeWebLive(IProvisionTargets targets, ISshRunner ssh, ILogger<VsCodeWebLive> log)
{
    private static readonly TimeSpan Timeout = TimeSpan.FromSeconds(60);

    /// <summary>What the guest said, or why it said nothing.</summary>
    public sealed record Answer((bool Installed, bool Active)? State, int? Exit, string? Problem);

    public Task<Answer> StatusAsync(Vm vm, CancellationToken ct) => RunAsync(vm, VsCodeWebScript.Status, ct);

    public Task<Answer> SwitchAsync(Vm vm, bool on, CancellationToken ct) => RunAsync(vm, on ? VsCodeWebScript.Enable : VsCodeWebScript.Disable, ct);

    private async Task<Answer> RunAsync(Vm vm, string script, CancellationToken ct)
    {
        if (vm.State != VmState.Running || vm.Deleting) return new(null, null, "vm-not-running");
        try
        {
            if (await targets.ResolveAsync(vm, ct).ConfigureAwait(false) is not { } target) return new(null, null, "vm-endpoint-unknown");
            var lines = new List<string>();
            var exit = await ssh.RunAsync(target, target.IsRoot ? "bash -s" : "sudo -n bash -s", script, new LineSink(lines), Timeout, ct).ConfigureAwait(false);
            List<string> copy;
            lock (lines) copy = [.. lines];
            return new(VsCodeWebScript.Parse(copy), exit, null);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            log.LogInformation("VS Code web on {Vm} could not be reached: {Reason}", vm.Name, ex.Message);
            return new(null, null, "vm-unreachable");
        }
    }

    private sealed class LineSink(List<string> lines) : IProgress<string>
    {
        public void Report(string value) { lock (lines) lines.Add(value); }
    }
}
