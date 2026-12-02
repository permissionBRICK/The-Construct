using System.Diagnostics;
using System.IO.Compression;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Construct.Agent.Engines;

/// <summary>
/// The values of one elevated engine install (<c>construct-agent.exe install-engine ...</c>): short, explicit
/// arguments (paths, a hash, a user name and a channel, never a secret or a script), so the elevated start needs
/// no <c>-EncodedCommand</c> and its command line stays a few hundred characters.
/// </summary>
public sealed record EngineInstallArgs(
    string Zip, string Sha256, string TokenFile, string ResultFile, string Log, string AdminUser, string Channel, string? BootstrapKey = null)
{
    public const string Command = "install-engine";

    /// <summary>The command line after the executable: <c>install-engine --zip ... [--bootstrap-key ...]</c>.</summary>
    public IReadOnlyList<string> ToArguments()
    {
        List<string> args =
        [
            Command, "--zip", Zip, "--sha256", Sha256, "--token-file", TokenFile, "--result-file", ResultFile, "--log", Log,
            "--admin-user", AdminUser, "--channel", Channel,
        ];
        if (!string.IsNullOrEmpty(BootstrapKey)) args.AddRange(["--bootstrap-key", BootstrapKey]);
        return args;
    }

    /// <summary>
    /// The arguments back (the first one is <c>install-engine</c>); null with <paramref name="error"/> for anything
    /// missing, repeated, unknown or malformed. Every path must be absolute: the elevated process does not run in the
    /// user's working directory.
    /// </summary>
    public static EngineInstallArgs? Parse(IReadOnlyList<string> args, out string? error)
    {
        error = null;
        if (args.Count == 0 || args[0] != Command) { error = "expected " + Command; return null; }
        var values = new Dictionary<string, string>(StringComparer.Ordinal);
        string[] known = ["--zip", "--sha256", "--token-file", "--result-file", "--log", "--admin-user", "--channel", "--bootstrap-key"];
        for (var i = 1; i < args.Count; i += 2)
        {
            var name = args[i];
            if (!known.Contains(name)) { error = "unknown argument " + name; return null; }
            if (i + 1 >= args.Count) { error = name + " needs a value"; return null; }
            if (!values.TryAdd(name, args[i + 1])) { error = name + " is given twice"; return null; }
        }

        foreach (var required in known[..^1])
            if (!values.TryGetValue(required, out var v) || v.Length == 0) { error = required + " is missing"; return null; }
        var sha = values["--sha256"];
        if (sha.Length != 64 || !sha.All(Uri.IsHexDigit)) { error = "--sha256 is not a SHA-256"; return null; }
        foreach (var path in new[] { "--zip", "--token-file", "--result-file", "--log", "--bootstrap-key" })
            if (values.TryGetValue(path, out var p) && p.Length > 0 && !Path.IsPathFullyQualified(p)) { error = path + " is not an absolute path"; return null; }
        return new EngineInstallArgs(values["--zip"], sha.ToLowerInvariant(), values["--token-file"], values["--result-file"], values["--log"],
            values["--admin-user"], values["--channel"], values.GetValueOrDefault("--bootstrap-key"));
    }
}

/// <summary>A command line for <c>ShellExecute</c>, which takes one string: quoted the way CommandLineToArgvW reads it back.</summary>
public static class WindowsCommandLine
{
    public static string Join(IEnumerable<string> arguments) => string.Join(' ', arguments.Select(Quote));

    /// <summary>One argument: as it is when nothing needs quoting; otherwise in quotes, a quote and the backslashes before it (or before the closing quote) escaped.</summary>
    public static string Quote(string value)
    {
        if (value.Length > 0 && !value.Any(c => c is ' ' or '"' or '\t' or '\n')) return value;
        var quoted = new StringBuilder("\"");
        var slashes = 0;
        foreach (var c in value)
        {
            if (c == '\\') { slashes++; continue; }
            quoted.Append('\\', c == '"' ? slashes * 2 + 1 : slashes).Append(c);
            slashes = 0;
        }

        return quoted.Append('\\', slashes * 2).Append('"').ToString();
    }
}

/// <summary>The Windows parts of the elevated install; tests pass a fake.</summary>
public interface IEngineInstallSystem
{
    /// <summary><c>%ProgramData%</c>: the engine goes to <c>Construct\host</c> under it.</summary>
    string ProgramData { get; }

    /// <summary>
    /// Creates <paramref name="directory"/> and each folder between it and <paramref name="parentRoot"/> that is missing,
    /// and makes every one of them writable by SYSTEM and Administrators only (inheritance off, owner Administrators),
    /// refusing a link or a file on the way. Check and change happen on one open handle per folder, so nobody can swap
    /// a folder for a link between the check and the ACL change (see <see cref="EngineInstallCommand.Components"/>).
    /// </summary>
    void EnsureProtectedDirectory(string parentRoot, string directory);

    /// <summary>Stops the engine service if it runs, waiting up to a minute.</summary>
    void StopService(string name);

    /// <summary>Runs the extracted installer (no window, output into <paramref name="log"/>); its exit code.</summary>
    Task<int> RunInstallerAsync(string installer, IReadOnlyList<string> arguments, TextWriter log, CancellationToken ct);
}

/// <summary>
/// The elevated part of setting up this PC's engine (<see cref="LocalEngineSetup"/>), in C#: it opens the package
/// once, denying writes, checks its SHA-256 on that handle and unpacks from it into <c>%ProgramData%\Construct\host</c>,
/// which it first makes writable by SYSTEM and Administrators only (as is <c>%ProgramData%\Construct</c>), refusing a
/// link anywhere on that path; every entry must land inside it. Then it runs the solo install unattended, its output
/// into the log, its outcome into the result file; an error of its own is written there as <c>failed</c> when the
/// installer wrote nothing.
/// </summary>
public static class EngineInstallCommand
{
    public const string ServiceName = "constructd";
    public const string InstallerEntry = "scripts/service/host/Install-ConstructHost.ps1";

    public static async Task<int> RunAsync(EngineInstallArgs args, IEngineInstallSystem system, CancellationToken ct)
    {
        await using var log = OpenLog(args.Log);
        try
        {
            var root = Path.Combine(system.ProgramData, "Construct");
            var dir = Path.Combine(root, "host");
            log.WriteLine($"install-engine: package {args.Zip}");
            await using (var stream = new FileStream(args.Zip, FileMode.Open, FileAccess.Read, FileShare.Read))
            {
                var hash = Convert.ToHexStringLower(await SHA256.HashDataAsync(stream, ct).ConfigureAwait(false));
                if (!hash.Equals(args.Sha256, StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("The host package changed after it was checked.");
                // The early check only gives a clear error before anything is touched; the protection itself checks
                // each folder again on the handle it changes.
                RefuseLinks(system.ProgramData, root);
                system.EnsureProtectedDirectory(system.ProgramData, root);
                if (Directory.Exists(dir) || File.Exists(dir))
                {
                    RefuseLinks(system.ProgramData, dir);
                    system.StopService(ServiceName);
                    for (var attempt = 1; ; attempt++)
                    {
                        try
                        {
                            Directory.Delete(dir, true);
                            break;
                        }
                        catch (Exception ex) when (attempt < 10 && ex is IOException or UnauthorizedAccessException)
                        {
                            await Task.Delay(500, ct).ConfigureAwait(false);
                        }
                    }
                }

                system.EnsureProtectedDirectory(system.ProgramData, dir);
                stream.Position = 0;
                using var archive = new ZipArchive(stream, ZipArchiveMode.Read, leaveOpen: true);
                Extract(archive, dir);
            }

            var installer = Path.Combine(dir, InstallerEntry.Replace('/', Path.DirectorySeparatorChar));
            if (!File.Exists(installer)) throw new InvalidDataException("The host package has no installer.");
            var arguments = InstallerArguments(args, dir, SupportsChannel(installer));
            log.WriteLine("install-engine: running " + installer);
            await log.FlushAsync(ct).ConfigureAwait(false);
            var code = await system.RunInstallerAsync(installer, arguments, log, ct).ConfigureAwait(false);
            log.WriteLine($"install-engine: the installer ended with exit code {code}");
            if (!File.Exists(args.ResultFile)) WriteResult(args.ResultFile, "failed", $"The installer ended with exit code {code} and no result.");
            return code;
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            try { log.WriteLine("install-engine: " + ex); } catch (IOException) { }
            if (!File.Exists(args.ResultFile)) WriteResult(args.ResultFile, "failed", FirstLine(ex.Message));
            return 1;
        }
    }

    /// <summary>The solo install's parameters, as the PowerShell installer takes them after <c>-File</c>.</summary>
    public static IReadOnlyList<string> InstallerArguments(EngineInstallArgs args, string dir, bool channel)
    {
        List<string> list =
        [
            "-Solo", "-SkipIsoBuild", "-TokenFile", args.TokenFile, "-ResultFile", args.ResultFile, "-AdminUser", args.AdminUser,
            "-ScriptsDir", Path.Combine(dir, "scripts"), "-PublishDir", Path.Combine(dir, "service"),
        ];
        if (!string.IsNullOrEmpty(args.BootstrapKey)) list.AddRange(["-BootstrapKeyPath", args.BootstrapKey]);
        // An installer from before the channel setting has no -Channel.
        if (channel && args.Channel.Length > 0) list.AddRange(["-Channel", args.Channel]);
        return list;
    }

    /// <summary>Whether the installer declares <c>-Channel</c>.</summary>
    public static bool SupportsChannel(string installer) =>
        Regex.IsMatch(File.ReadAllText(installer), @"\[string\]\s*\$Channel\b", RegexOptions.IgnoreCase);

    /// <summary>
    /// Refuses a link (symlink, junction, any reparse point) on <paramref name="path"/> and each of its parents up to,
    /// but not including, <paramref name="top"/>: anyone may create one under ProgramData, and it would put the tree
    /// under a parent this user controls.
    /// </summary>
    public static void RefuseLinks(string top, string path)
    {
        var stop = Path.TrimEndingDirectorySeparator(Path.GetFullPath(top));
        for (var at = Path.TrimEndingDirectorySeparator(Path.GetFullPath(path));
             at.Length > stop.Length && at.StartsWith(stop + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase);
             at = Path.GetDirectoryName(at) ?? stop)
        {
            FileSystemInfo info = new DirectoryInfo(at);
            if (!info.Exists) info = new FileInfo(at);
            if (!info.Exists) continue;
            if (info.Attributes.HasFlag(FileAttributes.ReparsePoint) || info.LinkTarget is not null)
                throw new IOException($"{at} is a link; remove it, then retry.");
        }
    }

    /// <summary>
    /// The folders from the first one under <paramref name="top"/> down to <paramref name="path"/>, outermost first: the
    /// ones <see cref="IEngineInstallSystem.EnsureProtectedDirectory"/> creates, checks and protects one at a time.
    /// <paramref name="path"/> must lie strictly inside <paramref name="top"/>.
    /// </summary>
    public static IReadOnlyList<string> Components(string top, string path)
    {
        var stop = Path.TrimEndingDirectorySeparator(Path.GetFullPath(top));
        var full = Path.TrimEndingDirectorySeparator(Path.GetFullPath(path));
        if (full.Length <= stop.Length || !full.StartsWith(stop + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
            throw new IOException($"{path} is not inside {top}.");
        var list = new List<string>();
        for (var at = full; at.Length > stop.Length; at = Path.GetDirectoryName(at) ?? stop) list.Add(at);
        list.Reverse();
        return list;
    }

    /// <summary>Unpacks every entry inside <paramref name="dir"/>; an entry that would land outside it (zip slip) stops the install.</summary>
    public static void Extract(ZipArchive archive, string dir)
    {
        var top = Path.TrimEndingDirectorySeparator(Path.GetFullPath(dir)) + Path.DirectorySeparatorChar;
        foreach (var entry in archive.Entries)
        {
            var target = Path.GetFullPath(Path.Combine(top, entry.FullName));
            if (!target.StartsWith(top, StringComparison.OrdinalIgnoreCase) || Path.IsPathRooted(entry.FullName))
                throw new InvalidDataException($"The host package has an entry outside its folder: {entry.FullName}");
            if (entry.FullName.EndsWith('/') || entry.FullName.EndsWith('\\'))
            {
                Directory.CreateDirectory(target);
                continue;
            }

            Directory.CreateDirectory(Path.GetDirectoryName(target)!);
            RefuseLinks(top, Path.GetDirectoryName(target)!);
            entry.ExtractToFile(target, overwrite: false);
        }
    }

    public static void WriteResult(string file, string result, string message) =>
        File.WriteAllText(file, new JsonObject { ["result"] = result, ["message"] = message }.ToJsonString(), new UTF8Encoding(false));

    private static StreamWriter OpenLog(string path)
    {
        // Shared for reading: the agent follows the installer's steps in it while this runs.
        var stream = new FileStream(path, FileMode.Create, FileAccess.Write, FileShare.Read | FileShare.Delete);
        return new StreamWriter(stream, new UTF8Encoding(false)) { AutoFlush = true };
    }

    private static string FirstLine(string text) => text.Split('\n', 2)[0].TrimEnd('\r');
}

/// <summary>Runs the extracted installer through Windows PowerShell without a window, its output into the log.</summary>
public static class PowerShellInstaller
{
    public static async Task<int> RunAsync(string installer, IReadOnlyList<string> arguments, TextWriter log, CancellationToken ct)
    {
        var info = new ProcessStartInfo("powershell.exe")
        {
            UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true, RedirectStandardInput = true,
            StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8,
        };
        foreach (var a in new[] { "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", installer }) info.ArgumentList.Add(a);
        foreach (var a in arguments) info.ArgumentList.Add(a);
        using var process = Process.Start(info) ?? throw new InvalidOperationException("Windows PowerShell did not start.");
        // Nothing answers a prompt: stdin is closed, -NonInteractive makes any prompt fail instead of waiting.
        process.StandardInput.Close();
        var gate = new object();
        async Task Pump(StreamReader reader)
        {
            while (await reader.ReadLineAsync(ct).ConfigureAwait(false) is { } line)
                lock (gate) log.WriteLine(line);
        }

        await Task.WhenAll(Pump(process.StandardOutput), Pump(process.StandardError), process.WaitForExitAsync(ct)).ConfigureAwait(false);
        return process.ExitCode;
    }
}
