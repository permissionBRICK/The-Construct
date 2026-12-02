using System.ComponentModel;
using System.Diagnostics;
using System.Security.Principal;
using Construct.Agent.Upgrade;

namespace Construct.Agent.Windows;

/// <summary>
/// The one-time upgrade on Windows (13.2): the old client's files open through DPAPI (current user, no entropy,
/// as <c>lib/AgentVm.Remote.ps1</c> and the Companion's vault wrote them), the engine installer runs with one
/// UAC prompt, ssh is Windows' OpenSSH client, and the old Companion's single-instance mutex is held.
/// </summary>
internal sealed class WindowsUpgradePlatform(string knownHostsFile) : DefaultUpgradePlatform(knownHostsFile)
{
    private const string CompanionMutex = @"Local\ConstructCompanion";
    private volatile bool _holdsCompanionMutex;

    public override Protection.IDataProtection? LegacyProtection { get; } = new DpapiProtection();

    public override string? LocalAppData => Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);

    public override string SshExecutable
    {
        get
        {
            var system = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "OpenSSH", "ssh.exe");
            return File.Exists(system) ? system : "ssh.exe";
        }
    }

    /// <summary>
    /// Takes the Companion's mutex on a thread of its own and keeps it until the process ends. While a Companion
    /// runs, the thread keeps trying; <see cref="OldWriters"/> names the Companion until it has the mutex.
    /// </summary>
    public void HoldCompanionMutex()
    {
        var thread = new Thread(() =>
        {
            using var mutex = new Mutex(false, CompanionMutex);
            while (true)
            {
                try
                {
                    if (mutex.WaitOne(TimeSpan.FromSeconds(2))) break;
                }
                catch (AbandonedMutexException)
                {
                    break;
                }
            }

            _holdsCompanionMutex = true;
            Thread.Sleep(Timeout.Infinite);
        }) { IsBackground = true, Name = "companion-mutex" };
        thread.Start();
    }

    public override IReadOnlyList<string> OldWriters()
    {
        var found = new List<string>();
        if (Count("Code") > 0) found.Add("VS Code");
        if (!_holdsCompanionMutex || Count("ConstructCompanion") > 0) found.Add("Construct Companion");
        return found;
    }

    /// <summary>Where launches of the elevated program are noted (shell.log); null notes nothing.</summary>
    public Action<string>? Log { get; set; }

    /// <summary>Whether this process already runs with an administrator token.</summary>
    public static bool IsElevated()
    {
        using var identity = WindowsIdentity.GetCurrent();
        return new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator);
    }

    public override async Task<int> RunElevatedAsync(string program, IReadOnlyList<string> arguments, CancellationToken ct)
    {
        var elevated = IsElevated();
        var info = ElevatedStart(program, arguments, elevated);
        Log?.Invoke($"elevated run: {Path.GetFileName(program)} {arguments.FirstOrDefault()} ({(elevated ? "already elevated, no prompt" : "runas")})");
        try
        {
            using var process = Process.Start(info) ?? throw new AgentFailure(502, "engine-install-failed", "The installer did not start.");
            Log?.Invoke($"elevated run: pid {process.Id}");
            await process.WaitForExitAsync(ct).ConfigureAwait(false);
            Log?.Invoke($"elevated run: pid {process.Id} exited with {process.ExitCode}");
            return process.ExitCode;
        }
        catch (Win32Exception ex) when (ex.NativeErrorCode == 1223)
        {
            Log?.Invoke("elevated run: the administrator prompt was declined");
            throw new AgentFailure(409, "elevation-declined", "The administrator prompt was declined; the engine was not installed.");
        }
        catch (Exception ex) when (ex is not AgentFailure and not OperationCanceledException)
        {
            Log?.Invoke($"elevated run failed: {ex.GetType().Name} 0x{ex.HResult:X8}{(ex is Win32Exception w ? $" (Windows error {w.NativeErrorCode})" : "")}: {ex.Message}");
            throw;
        }
    }

    /// <summary>
    /// How the elevated program starts. Already elevated: directly, no prompt. Otherwise through the shell's runas
    /// with a normal window style: the agent is a windowless WinExe, so nothing shows, and a hidden-window runas is
    /// what some elevation tools (Admin By Request) failed on. The arguments are paths and fixed switches, no secret.
    /// </summary>
    internal static ProcessStartInfo ElevatedStart(string program, IReadOnlyList<string> arguments, bool elevated)
    {
        if (elevated)
        {
            var direct = new ProcessStartInfo(program) { UseShellExecute = false, CreateNoWindow = true };
            foreach (var a in arguments) direct.ArgumentList.Add(a);
            return direct;
        }

        return new ProcessStartInfo(program, Construct.Agent.Engines.WindowsCommandLine.Join(arguments)) { UseShellExecute = true, Verb = "runas", WindowStyle = ProcessWindowStyle.Normal };
    }

    public override bool CanHostEngine => Environment.Is64BitOperatingSystem;

    /// <summary>Restarts Windows at once (<c>shutdown /r /t 0</c>, which a signed-in user may run); no window, no dialog of ours.</summary>
    public override async Task RestartWindowsAsync(CancellationToken ct)
    {
        var shutdown = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "shutdown.exe");
        var info = new ProcessStartInfo(shutdown) { UseShellExecute = false, CreateNoWindow = true, RedirectStandardError = true, RedirectStandardOutput = true };
        foreach (var arg in new[] { "/r", "/t", "0" }) info.ArgumentList.Add(arg);
        using var process = Process.Start(info) ?? throw new AgentFailure(502, "restart-failed", "Windows could not be restarted.");
        var error = await process.StandardError.ReadToEndAsync(ct).ConfigureAwait(false);
        await process.WaitForExitAsync(ct).ConfigureAwait(false);
        if (process.ExitCode != 0)
            throw new AgentFailure(502, "restart-failed", error.Trim() is { Length: > 0 } said ? "Windows could not be restarted: " + said.Split('\n')[0].Trim() : "Windows could not be restarted.");
    }
}
