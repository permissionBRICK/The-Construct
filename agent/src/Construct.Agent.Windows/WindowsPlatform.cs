using System.Diagnostics;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using Construct.Agent.Device;
using Construct.Agent.Update;
using Construct.Companion.Core.Abstractions;
using Construct.Companion.Core.Desktop;
using Construct.Companion.Windows;
using Microsoft.Win32;

namespace Construct.Agent.Windows;

/// <summary>
/// The Windows device: toasts under the Construct AUMID (the Companion's <see cref="WinRtToastRaiser"/>),
/// the microphone through WASAPI, the workspace share through <c>net use</c>, start with Windows as the
/// current user's Run value, and Hyper-V VMs on this PC's engine dialled at their own address.
/// </summary>
internal sealed partial class WindowsPlatform : IDevicePlatform, IAgentLauncher
{
    public const string RunValue = "ConstructAgent";
    private readonly CurrentUserRegistry _registry = new();
    private readonly string _executable;

    public WindowsPlatform(string executable, string iconPath)
    {
        _executable = executable;
        Home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        VsCodeUserDirectory = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "Code", "User");
        SshExecutable = FindSsh();
        Register(iconPath);
        Notifications = new WinRtToastRaiser(new DesktopRegistration(_registry, executable));
        Microphone = new WasapiAudioCapture();
        Shares = new NetUseShares();
        T3Desktop = new WindowsT3Desktop();
    }

    public string Name => "windows";

    public string Home { get; }

    public string? VsCodeUserDirectory { get; }

    public string SshExecutable { get; }


    public IToastRaiser? Notifications { get; }

    public IAudioCapture? Microphone { get; }

    public IShareMapper? Shares { get; }

    public IT3DesktopPlatform? T3Desktop { get; }

    public Task OpenAsync(string uri, CancellationToken ct)
    {
        // Only links the agent built itself reach here; a scheme check keeps a file path or a program out.
        if (!Uri.TryCreate(uri, UriKind.Absolute, out var parsed) || parsed.Scheme is not ("http" or "https" or "vscode"))
            throw new AgentFailure(400, "invalid-link", "Only http, https and vscode links are opened.");
        using var _ = Process.Start(new ProcessStartInfo(parsed.AbsoluteUri) { UseShellExecute = true });
        return Task.CompletedTask;
    }

    /// <summary>Explorer on the file, selected in its folder; on the folder alone when the file is not there yet.</summary>
    public Task OpenFolderAsync(string path, CancellationToken ct)
    {
        var full = Path.GetFullPath(path);
        var start = new ProcessStartInfo(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows), "explorer.exe")) { UseShellExecute = false };
        // Explorer parses its own command line: the path is quoted after the switch, as it expects.
        if (File.Exists(full)) start.Arguments = "/select,\"" + full + "\"";
        else
        {
            var folder = Directory.Exists(full) ? full : Path.GetDirectoryName(full)!;
            Directory.CreateDirectory(folder);
            start.ArgumentList.Add(folder);
        }
        using var _ = Process.Start(start);
        return Task.CompletedTask;
    }

    /// <summary>
    /// The Windows save dialog on its own STA thread, owned by an invisible top-most form so it shows in front of the
    /// agent's window; the file is written as UTF-8 without a BOM. Closing the dialog is a cancel.
    /// </summary>
    public async Task<SaveFileResult> SaveTextFileAsync(string suggestedName, string content, string? filterLabel, string? extension, CancellationToken ct)
    {
        if (await PickSavePathAsync(suggestedName, filterLabel, extension, ct).ConfigureAwait(false) is not { } chosen) return SaveFileResult.Cancel;
        try
        {
            await File.WriteAllTextAsync(chosen, content, new UTF8Encoding(false), ct).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            throw new AgentFailure(409, "save-failed", "The file could not be saved there: " + ex.Message);
        }

        return SaveFileResult.At(chosen);
    }

    public Task<string?> PickSavePathAsync(string suggestedName, string? filterLabel, string? extension, CancellationToken ct) =>
        DialogAsync(owner =>
        {
            using var dialog = new System.Windows.Forms.SaveFileDialog
            {
                FileName = suggestedName,
                InitialDirectory = DownloadsFolder(),
                OverwritePrompt = true,
                AddExtension = extension is not null,
                DefaultExt = extension ?? "",
                Filter = Filter(filterLabel, extension),
            };
            return dialog.ShowDialog(owner) == System.Windows.Forms.DialogResult.OK && !string.IsNullOrEmpty(dialog.FileName) ? dialog.FileName : null;
        }, "save-dialog", ct);

    public Task<string?> PickOpenPathAsync(string? filterLabel, string? extension, CancellationToken ct) =>
        DialogAsync(owner =>
        {
            using var dialog = new System.Windows.Forms.OpenFileDialog
            {
                InitialDirectory = DownloadsFolder(),
                CheckFileExists = true,
                Multiselect = false,
                Filter = Filter(filterLabel, extension),
            };
            return dialog.ShowDialog(owner) == System.Windows.Forms.DialogResult.OK && !string.IsNullOrEmpty(dialog.FileName) ? dialog.FileName : null;
        }, "open-dialog", ct);

    private static string Filter(string? filterLabel, string? extension) =>
        extension is null ? "All files (*.*)|*.*" : $"{filterLabel ?? extension.ToUpperInvariant() + " file"} (*.{extension})|*.{extension}|All files (*.*)|*.*";

    /// <summary>
    /// Runs a file dialog on its own STA thread over an invisible topmost owner, so it comes up in front of the window
    /// that asked; the chosen path, or null for the user's cancel.
    /// </summary>
    private static Task<string?> DialogAsync(Func<System.Windows.Forms.IWin32Window, string?> show, string name, CancellationToken ct)
    {
        var done = new TaskCompletionSource<string?>(TaskCreationOptions.RunContinuationsAsynchronously);
        var thread = new Thread(() =>
        {
            try
            {
                using var owner = new System.Windows.Forms.Form
                {
                    TopMost = true, ShowInTaskbar = false, FormBorderStyle = System.Windows.Forms.FormBorderStyle.None, Opacity = 0,
                    StartPosition = System.Windows.Forms.FormStartPosition.CenterScreen, Size = new System.Drawing.Size(1, 1),
                };
                owner.Show();
                owner.Activate();
                done.TrySetResult(show(owner));
            }
            catch (Exception ex)
            {
                done.TrySetException(ex);
            }
        }) { IsBackground = true, Name = name };
        thread.SetApartmentState(ApartmentState.STA);
        thread.Start();
        return done.Task.WaitAsync(ct);
    }

    /// <summary>The user's Downloads folder (its known-folder path under the profile), else Documents.</summary>
    private string DownloadsFolder() =>
        Path.Combine(Home, "Downloads") is var downloads && Directory.Exists(downloads) ? downloads : Environment.GetFolderPath(Environment.SpecialFolder.MyDocuments);

    public Task OpenTerminalAsync(string alias, CancellationToken ct)
    {
        // A console window running ssh with the alias from ~/.ssh/config.
        using var _ = Process.Start(new ProcessStartInfo(SshExecutable) { UseShellExecute = true, ArgumentList = { alias } });
        return Task.CompletedTask;
    }

    /// <summary>
    /// Construct's patched T3 Code desktop app, as the old client installed it (<c>Programs\t3code</c>, with the record of
    /// the patched build in <c>The-Construct\artifacts\t3code\installed.json</c>): started detached, as the Companion did;
    /// a running one comes to the front (the app allows one instance). False without one: a stock T3 Desktop would not
    /// know this agent, so the web UI opens instead. A <c>t3code://threads/...</c> link goes on its command line: T3 Desktop
    /// opens that thread, and a running one gets it from the second instance and comes to the front on it.
    /// </summary>
    public Task<bool> OpenT3DesktopAsync(string? link, CancellationToken ct)
    {
        var local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        var directory = Path.Combine(local, "Programs", "t3code");
        if (!File.Exists(Path.Combine(local, "The-Construct", "artifacts", "t3code", "installed.json"))) return Task.FromResult(false);
        return Task.FromResult(WindowsT3Desktop.StartDetached(directory, link));
    }

    /// <summary>
    /// Saves the VM's self-signed T3 Code HTTPS CA under <c>%LOCALAPPDATA%\The-Construct\artifacts\t3code\</c> and
    /// imports it into the Windows Trusted Root store when not already trusted (LocalMachine when elevated, otherwise
    /// CurrentUser — which shows one confirmation dialog). Superseded CAs for the same VM are removed afterwards.
    /// </summary>
    public Task TrustT3CaAsync(string vmName, string pem, CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(vmName) || string.IsNullOrWhiteSpace(pem)) return Task.CompletedTask;
        try
        {
            using var cert = X509Certificate2.CreateFromPem(pem);
            var thumb = cert.Thumbprint;
            if (string.IsNullOrEmpty(thumb)) return Task.CompletedTask;

            var local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            var dir = Path.Combine(local, "The-Construct", "artifacts", "t3code");
            var safeName = Regex.Replace(vmName.Trim(), "[^A-Za-z0-9._-]", "_");
            var fileName = string.Equals(safeName, "agent-vm", StringComparison.OrdinalIgnoreCase)
                ? "construct-t3-ca.crt"
                : $"construct-t3-ca-{safeName}.crt";
            var path = Path.Combine(dir, fileName);

            string? previousThumb = null;
            if (File.Exists(path))
            {
                try
                {
                    using var old = X509Certificate2.CreateFromPem(File.ReadAllText(path));
                    previousThumb = old.Thumbprint;
                }
                catch (Exception ex) when (ex is CryptographicException or IOException) { }
            }

            if (!HasRootCert(StoreLocation.LocalMachine, thumb) && !HasRootCert(StoreLocation.CurrentUser, thumb))
            {
                var elevated = new WindowsPrincipal(WindowsIdentity.GetCurrent()).IsInRole(WindowsBuiltInRole.Administrator);
                var targetLocation = elevated ? StoreLocation.LocalMachine : StoreLocation.CurrentUser;
                using var store = new X509Store(StoreName.Root, targetLocation);
                store.Open(OpenFlags.ReadWrite);
                store.Add(cert);
            }

            if (!string.IsNullOrEmpty(previousThumb) && !string.Equals(previousThumb, thumb, StringComparison.OrdinalIgnoreCase))
            {
                TryRemoveRootCert(StoreLocation.CurrentUser, previousThumb);
                if (new WindowsPrincipal(WindowsIdentity.GetCurrent()).IsInRole(WindowsBuiltInRole.Administrator))
                    TryRemoveRootCert(StoreLocation.LocalMachine, previousThumb);
            }

            Directory.CreateDirectory(dir);
            var temp = path + ".tmp";
            File.WriteAllText(temp, pem.Replace("\r\n", "\n", StringComparison.Ordinal).TrimEnd() + "\n", Encoding.ASCII);
            File.Move(temp, path, overwrite: true);
        }
        catch (Exception ex) when (ex is CryptographicException or IOException or UnauthorizedAccessException or ArgumentException)
        {
            // Best-effort: declining the Windows prompt or a locked store never fails T3 pairing itself.
        }

        return Task.CompletedTask;
    }

    private static bool HasRootCert(StoreLocation location, string thumbprint)
    {
        try
        {
            using var store = new X509Store(StoreName.Root, location);
            store.Open(OpenFlags.ReadOnly);
            var found = store.Certificates.Find(X509FindType.FindByThumbprint, thumbprint, validOnly: false);
            return found.Count > 0;
        }
        catch (CryptographicException) { return false; }
    }

    private static void TryRemoveRootCert(StoreLocation location, string thumbprint)
    {
        try
        {
            using var store = new X509Store(StoreName.Root, location);
            store.Open(OpenFlags.ReadWrite);
            var found = store.Certificates.Find(X509FindType.FindByThumbprint, thumbprint, validOnly: false);
            foreach (var old in found) store.Remove(old);
        }
        catch (CryptographicException) { }
    }

    public bool? StartWithOs => _registry.ReadString(DesktopRegistration.RunKey, RunValue) is { Length: > 0 };

    public void SetStartWithOs(bool on, string executable)
    {
        if (on) _registry.WriteString(DesktopRegistration.RunKey, RunValue, $"\"{executable}\" --background");
        else _registry.DeleteValue(DesktopRegistration.RunKey, RunValue);
    }

    /// <summary>
    /// Starts an installed version; the Run value follows it so the next sign-in starts the same one. The surfaces open
    /// now open again in it (<c>--open pop,win</c>).
    /// </summary>
    public Task LaunchAsync(string executable, IReadOnlyList<string> surfaces, CancellationToken ct)
    {
        if (StartWithOs == true) SetStartWithOs(true, executable);
        var start = new ProcessStartInfo(executable) { UseShellExecute = false, ArgumentList = { "--background" } };
        if (surfaces.Count > 0)
        {
            start.ArgumentList.Add("--open");
            start.ArgumentList.Add(string.Join(',', surfaces));
        }

        using var _ = Process.Start(start);
        return Task.CompletedTask;
    }

    /// <summary>
    /// The current user's registration of the toast sender and the <c>construct://</c> links a toast
    /// opens (the Companion's installer wrote these for the Companion; the agent writes its own).
    /// </summary>
    private void Register(string iconPath)
    {
        _registry.WriteString(DesktopRegistration.ToastKey, "DisplayName", "The Construct");
        _registry.WriteString(DesktopRegistration.ToastKey, "IconUri", iconPath);
        _registry.WriteString(DesktopRegistration.ProtocolKey, null, "URL:Construct");
        _registry.WriteString(DesktopRegistration.ProtocolKey, "URL Protocol", "");
        _registry.WriteString(DesktopRegistration.ProtocolKey + @"\shell\open\command", null, $"\"{_executable}\" \"%1\"");
    }

    private static string FindSsh()
    {
        foreach (var directory in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries))
        {
            var path = Path.Combine(directory, "ssh.exe");
            if (File.Exists(path)) return path;
        }

        var system = Path.Combine(Environment.GetEnvironmentVariable("SystemRoot") ?? @"C:\Windows", "System32", "OpenSSH", "ssh.exe");
        return File.Exists(system) ? system : "ssh";
    }

    /// <summary>
    /// <c>Mount-RepoShare</c> (Provision-AgentVM.ps1) without its prompt: a letter that already shows the
    /// share is reused, else the first free one from Z down; the credential goes to the credential manager
    /// (<c>cmdkey</c>) and the mapping is persistent.
    /// </summary>
    private sealed partial class NetUseShares : IShareMapper
    {
        public async Task<string?> MappedAsync(string unc, CancellationToken ct) =>
            Mappings(await NetAsync(ct, "use").ConfigureAwait(false)).FirstOrDefault(m => m.Unc.Equals(unc, StringComparison.OrdinalIgnoreCase)).Letter;

        public async Task<string> MapAsync(string unc, string user, string password, CancellationToken ct)
        {
            var mappings = Mappings(await NetAsync(ct, "use").ConfigureAwait(false));
            var letter = mappings.FirstOrDefault(m => m.Unc.Equals(unc, StringComparison.OrdinalIgnoreCase)).Letter;
            if (letter is null)
            {
                var used = DriveInfo.GetDrives().Select(d => d.Name[..2].ToUpperInvariant()).Concat(mappings.Select(m => m.Letter)).ToHashSet();
                letter = Enumerable.Range('D', 'Z' - 'D' + 1).Reverse().Select(c => $"{(char)c}:").FirstOrDefault(l => !used.Contains(l))
                    ?? throw new AgentFailure(409, "no-drive-letter", "No drive letter is free.");
            }
            else
            {
                await NetAsync(ct, "use", letter, "/delete", "/y").ConfigureAwait(false);
            }

            var server = unc.TrimStart('\\').Split('\\')[0];
            await RunAsync("cmdkey.exe", ct, $"/add:{server}", $"/user:{user}", $"/pass:{password}").ConfigureAwait(false);
            var (code, _) = await NetAsync(ct, "use", letter, unc, "/persistent:yes").ConfigureAwait(false);
            if (code != 0) throw new AgentFailure(502, "share-failed", $"Windows could not map {unc}; is the VM running?");
            return letter;
        }

        public async Task UnmapAsync(string unc, CancellationToken ct)
        {
            if (await MappedAsync(unc, ct).ConfigureAwait(false) is { } letter) await NetAsync(ct, "use", letter, "/delete", "/y").ConfigureAwait(false);
        }

        private static IEnumerable<(string Letter, string Unc)> Mappings((int Code, string Output) net) =>
            net.Output.Split('\n').Select(l => Mapping().Match(l)).Where(m => m.Success).Select(m => (m.Groups[1].Value.ToUpperInvariant(), m.Groups[2].Value));

        private static Task<(int, string)> NetAsync(CancellationToken ct, params string[] arguments) => RunAsync("net.exe", ct, arguments);

        private static async Task<(int, string)> RunAsync(string file, CancellationToken ct, params string[] arguments)
        {
            var start = new ProcessStartInfo(file) { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true };
            foreach (var argument in arguments) start.ArgumentList.Add(argument);
            using var process = Process.Start(start)!;
            var output = await process.StandardOutput.ReadToEndAsync(ct).ConfigureAwait(false);
            await process.WaitForExitAsync(ct).ConfigureAwait(false);
            return (process.ExitCode, output);
        }

        [GeneratedRegex(@"\s([A-Za-z]:)\s+(\\\\\S+)")]
        private static partial Regex Mapping();
    }

    private sealed class WindowsT3Desktop : IT3DesktopPlatform
    {
        private readonly string _installDirectory;

        public WindowsT3Desktop()
        {
            var local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            ArtifactDirectory = Path.Combine(local, "The-Construct", "artifacts", "t3code");
            _installDirectory = Path.Combine(local, "Programs", "t3code");
        }

        public string ArtifactDirectory { get; }

        public bool IsInstalled() => FindExecutable(_installDirectory) is not null;

        public bool IsRunning()
        {
            if (!Directory.Exists(_installDirectory)) return false;
            var prefix = _installDirectory.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar) + Path.DirectorySeparatorChar;
            foreach (var process in Process.GetProcesses())
            {
                using (process)
                {
                    try
                    {
                        var file = process.MainModule?.FileName;
                        if (file is not null && file.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) return true;
                    }
                    catch (Exception ex) when (ex is System.ComponentModel.Win32Exception or InvalidOperationException)
                    {
                        // Foreign-session or exited processes cannot be queried; they are not our T3 Desktop.
                    }
                }
            }

            return false;
        }

        public async Task<int> RunInstallerAsync(string installerPath, bool allowCloseRunning, CancellationToken ct)
        {
            var start = new ProcessStartInfo(installerPath) { UseShellExecute = false, CreateNoWindow = true };
            if (allowCloseRunning) start.ArgumentList.Add("--updated");
            start.ArgumentList.Add("/S");
            using var process = Process.Start(start) ?? throw new IOException("Could not start the T3 Code Desktop installer.");
            using var limit = CancellationTokenSource.CreateLinkedTokenSource(ct);
            limit.CancelAfter(TimeSpan.FromMinutes(10));
            try
            {
                await process.WaitForExitAsync(limit.Token).ConfigureAwait(false);
                return process.ExitCode;
            }
            catch (OperationCanceledException) when (!ct.IsCancellationRequested)
            {
                try { process.Kill(entireProcessTree: true); } catch (InvalidOperationException) { }
                throw new AgentFailure(504, "t3-desktop-timeout", "The T3 Code Desktop installer did not finish in time.");
            }
        }

        public Task<bool> LaunchAsync(CancellationToken ct) => Task.FromResult(StartDetached(_installDirectory, null));

        internal static string? FindExecutable(string directory) =>
            Directory.Exists(directory)
                ? Directory.EnumerateFiles(directory, "*.exe")
                    .FirstOrDefault(p => !Path.GetFileName(p).StartsWith("Uninstall", StringComparison.OrdinalIgnoreCase))
                : null;

        internal static bool StartDetached(string directory, string? link)
        {
            var executable = FindExecutable(directory);
            if (executable is null) return false;
            var start = new ProcessStartInfo(executable) { UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = directory };
            if (link is not null) start.ArgumentList.Add(link);
            // Electron attaches to its parent's console unless told not to.
            start.Environment["ELECTRON_NO_ATTACH_CONSOLE"] = "1";
            using var _ = Process.Start(start);
            return true;
        }
    }
}

/// <summary>The device's secrets under DPAPI for the current user (11.1), through the agent's protection interface.</summary>
internal sealed class DpapiProtection : Construct.Agent.Protection.IDataProtection
{
    public string Name => "dpapi";

    public bool Weak => false;

    public byte[] Protect(ReadOnlySpan<byte> plaintext)
    {
        var bytes = plaintext.ToArray();
        try { return ProtectedData.Protect(bytes, null, DataProtectionScope.CurrentUser); }
        finally { CryptographicOperations.ZeroMemory(bytes); }
    }

    public byte[] Unprotect(ReadOnlySpan<byte> protectedBytes) => ProtectedData.Unprotect(protectedBytes.ToArray(), null, DataProtectionScope.CurrentUser);
}
