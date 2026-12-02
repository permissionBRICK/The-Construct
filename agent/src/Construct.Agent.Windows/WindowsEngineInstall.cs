using System.Diagnostics;
using System.Security.AccessControl;
using System.Security.Principal;
using Construct.Agent.Engines;

namespace Construct.Agent.Windows;

/// <summary>
/// The Windows parts of <c>construct-agent.exe install-engine</c> (<see cref="EngineInstallCommand"/>), which runs
/// elevated: ACLs, the engine service, and Windows PowerShell for the installer itself.
/// </summary>
internal sealed class WindowsEngineInstall : IEngineInstallSystem
{
    public string ProgramData => Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData);

    /// <summary>SYSTEM and Administrators full control, Users read and execute; inheritance off, owner Administrators.</summary>
    public void Protect(string directory)
    {
        var acl = new DirectorySecurity();
        acl.SetAccessRuleProtection(isProtected: true, preserveInheritance: false);
        var inherit = InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit;
        foreach (var (sid, rights) in new[]
                 {
                     (WellKnownSidType.LocalSystemSid, FileSystemRights.FullControl),
                     (WellKnownSidType.BuiltinAdministratorsSid, FileSystemRights.FullControl),
                     (WellKnownSidType.BuiltinUsersSid, FileSystemRights.ReadAndExecute),
                 })
            acl.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(sid, null), rights, inherit, PropagationFlags.None, AccessControlType.Allow));
        acl.SetOwner(new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null));
        new DirectoryInfo(directory).SetAccessControl(acl);
    }

    public void StopService(string name)
    {
        if (Sc("query", name) is not { } state || state.Contains("STOPPED", StringComparison.Ordinal)) return;
        Sc("stop", name);
        var until = DateTime.UtcNow.AddSeconds(60);
        while (DateTime.UtcNow < until)
        {
            if (Sc("query", name) is not { } now || now.Contains("STOPPED", StringComparison.Ordinal)) return;
            Thread.Sleep(500);
        }
    }

    public Task<int> RunInstallerAsync(string installer, IReadOnlyList<string> arguments, TextWriter log, CancellationToken ct) =>
        PowerShellInstaller.RunAsync(installer, arguments, log, ct);

    /// <summary><c>sc.exe</c>'s output, or null when the service does not exist (or sc fails).</summary>
    private static string? Sc(string verb, string name)
    {
        var info = new ProcessStartInfo(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "sc.exe"))
        {
            UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true,
        };
        info.ArgumentList.Add(verb);
        info.ArgumentList.Add(name);
        using var process = Process.Start(info);
        if (process is null) return null;
        var output = process.StandardOutput.ReadToEnd();
        process.StandardError.ReadToEnd();
        process.WaitForExit();
        // 1060: the service does not exist; 1062: it is not running (stop).
        return process.ExitCode is 0 or 1062 ? output : null;
    }
}
