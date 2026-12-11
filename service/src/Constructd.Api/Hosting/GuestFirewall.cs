using System.Net.NetworkInformation;
using Constructd.Core.Abstractions;
using Constructd.Core.Configuration;

namespace Constructd.Api.Hosting;

/// <summary>Windows binds the installer's interface rule to an adapter instance. Rebind on
/// startup and after Hyper-V replaces that adapter, without opening the LAN.</summary>
public sealed class GuestFirewall(ConstructdOptions options, IProcessRunner runner, ILogger<GuestFirewall> logger) : BackgroundService
{
    private string? _bound;

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        var alias = $"vEthernet ({options.SwitchName})";
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(30));
        do
        {
            try
            {
                var adapter = NetworkInterface.GetAllNetworkInterfaces().FirstOrDefault(n =>
                    string.Equals(n.Name, alias, StringComparison.OrdinalIgnoreCase));
                await RefreshAsync(adapter?.Id, stoppingToken);
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                logger.LogWarning("Cannot refresh the guest firewall rule ({Error}). Will retry.", ex.GetType().Name);
            }
        } while (await timer.WaitForNextTickAsync(stoppingToken));
    }

    public async Task RefreshAsync(string? adapterId, CancellationToken ct)
    {
        if (adapterId is null) { _bound = null; return; }
        if (_bound == adapterId) return;
        // Match the exact adapter again inside PowerShell. Create before removing the old
        // rule so a temporary failure cannot remove the VM's existing access.
        var script = $$"""
            $ErrorActionPreference = 'Stop'
            $nic = Get-NetAdapter | Where-Object { [guid]$_.InterfaceGuid -eq [guid]'{{Guid.Parse(adapterId):D}}' }
            if (!$nic -or [System.Management.Automation.WildcardPattern]::ContainsWildcardCharacters($nic.Name)) { throw 'Invalid guest adapter' }
            $name = 'Construct constructd guests'
            $old = @(Get-NetFirewallRule -DisplayName $name -ErrorAction SilentlyContinue)
            New-NetFirewallRule -DisplayName $name -Direction Inbound -Action Allow -Protocol TCP -LocalPort {{options.ApiPort()}} -InterfaceAlias $nic.Name -Profile Any | Out-Null
            if ($old) { $old | Remove-NetFirewallRule }
            """;
        var result = await runner.RunAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script],
            null, TimeSpan.FromSeconds(30), null, ct);
        if (!result.Succeeded) throw new InvalidOperationException("Guest firewall rule update failed.");
        _bound = adapterId;
    }
}
