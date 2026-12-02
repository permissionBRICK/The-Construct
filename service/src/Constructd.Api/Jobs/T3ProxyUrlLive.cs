using Constructd.Core.Abstractions;
using Constructd.Core.Domain;
using Constructd.Core.Logic;

namespace Constructd.Api.Jobs;

/// <summary>
/// Writes a changed T3 Code proxy address (<see cref="ProvisionSettings.T3CodeProxyUrl"/>) into a running VM at once,
/// as the old client's Settings did: the pairing links use it from the next one on. A VM that is off or cannot be
/// reached keeps the stored address for its next provision, which writes it too.
/// </summary>
public sealed class T3ProxyUrlLive(IProvisionTargets targets, ISshRunner ssh, ILogger<T3ProxyUrlLive> log)
{
    private static readonly TimeSpan Timeout = TimeSpan.FromSeconds(30);

    /// <summary>True when the VM stored <paramref name="normalized"/> ("" removes it); false when it is off or the write failed.</summary>
    public async Task<bool> ApplyAsync(Vm vm, string normalized, CancellationToken ct)
    {
        if (vm.State != VmState.Running || vm.Deleting) return false;
        try
        {
            if (await targets.ResolveAsync(vm, ct).ConfigureAwait(false) is not { } target) return false;
            var exit = await ssh.RunAsync(target, target.IsRoot ? "bash -s" : "sudo -n bash -s", T3ProxyUrl.ApplyScript(normalized), null, Timeout, ct)
                .ConfigureAwait(false);
            if (exit == 0) return true;
            log.LogInformation("The T3 Code proxy address was not written into {Vm} (exit {Exit}); its next provision writes it.", vm.Name, exit);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            log.LogInformation("The T3 Code proxy address was not written into {Vm}: {Reason}; its next provision writes it.", vm.Name, ex.Message);
        }

        return false;
    }
}
