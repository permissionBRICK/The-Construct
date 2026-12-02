using System.ComponentModel;
using System.IO.Compression;
using System.Security.Cryptography;
using System.Text.Json.Nodes;
using Construct.Agent.Engines;

namespace Construct.Agent.Tests;

/// <summary>
/// The elevated part of the engine setup (<c>construct-agent.exe install-engine</c>): its short command line, and the
/// checks it keeps from the PowerShell it replaced: the package's hash before anything is touched, no link on the path,
/// no entry outside the folder, the service stopped before its folder is replaced.
/// </summary>
public sealed class EngineInstallCommandTests : IDisposable
{
    private readonly string _dir = Directory.CreateTempSubdirectory("engine-install-").FullName;

    public void Dispose() => Directory.Delete(_dir, true);

    private string At(string name) => Path.Combine(_dir, name);

    private EngineInstallArgs Args(string zip, string? sha = null) => new(
        zip, sha ?? Convert.ToHexStringLower(SHA256.HashData(File.ReadAllBytes(zip))), At("token.json"), At("result.json"), At("install.log"),
        "PC\\someone", "nightly", null);

    private string Package(params (string Name, string Text)[] entries)
    {
        var zip = At("package.zip");
        using var archive = ZipFile.Open(zip, ZipArchiveMode.Create);
        foreach (var (name, text) in entries)
            using (var writer = new StreamWriter(archive.CreateEntry(name).Open()))
                writer.Write(text);
        return zip;
    }

    private sealed class FakeSystem(string programData) : IEngineInstallSystem
    {
        public List<string> Calls { get; } = [];

        public IReadOnlyList<string>? Arguments { get; private set; }

        public Func<IReadOnlyList<string>, int> Installer { get; set; } = _ => 0;

        public string ProgramData { get; } = programData;

        /// <summary>Runs as the protection starts: what another process could do right after the early link check.</summary>
        public Action<string>? BeforeEnsure { get; set; }

        /// <summary>The portable shape of the Windows walk: one folder at a time, created if missing, a link or file refused.</summary>
        public void EnsureProtectedDirectory(string parentRoot, string directory)
        {
            BeforeEnsure?.Invoke(directory);
            Calls.Add("ensure " + Path.GetRelativePath(ProgramData, directory));
            foreach (var at in EngineInstallCommand.Components(parentRoot, directory))
            {
                if (File.Exists(at) && !Directory.Exists(at)) throw new IOException($"{at} is a file; remove it, then retry.");
                if (!Directory.Exists(at) && new FileInfo(at).LinkTarget is null) Directory.CreateDirectory(at);
                var info = new DirectoryInfo(at);
                if (info.LinkTarget is not null || info.Attributes.HasFlag(FileAttributes.ReparsePoint))
                    throw new IOException($"{at} is a link; remove it, then retry.");
                Calls.Add("protect " + Path.GetRelativePath(ProgramData, at));
            }
        }

        public void StopService(string name) => Calls.Add("stop " + name);

        public Task<int> RunInstallerAsync(string installer, IReadOnlyList<string> arguments, TextWriter log, CancellationToken ct)
        {
            Calls.Add("run " + Path.GetRelativePath(ProgramData, installer));
            Arguments = arguments;
            log.WriteLine("==> Checking the inputs");
            return Task.FromResult(Installer(arguments));
        }
    }

    private FakeSystem System_()
    {
        var programData = At("ProgramData");
        Directory.CreateDirectory(programData);
        return new FakeSystem(programData);
    }

    private JsonObject Result() => (JsonObject)JsonNode.Parse(File.ReadAllText(At("result.json")))!;

    [Fact]
    public void The_arguments_round_trip_and_stay_short()
    {
        // Paths of this OS (the elevated command runs on Windows, where they look like C:\Users\...\engine-package.zip).
        var data = At("Local Construct");
        var args = new EngineInstallArgs(Path.Combine(data, "engine-package.zip"), new string('a', 64), Path.Combine(data, "engine-token.json"),
            Path.Combine(data, "engine-install.json"), Path.Combine(data, "engine-install.log"), @"PC\someone", "nightly", At("some one key"));
        var list = args.ToArguments();
        Assert.Equal("install-engine", list[0]);
        Assert.Equal(args, EngineInstallArgs.Parse(list, out var error));
        Assert.Null(error);
        // Seven paths and a few words: a few hundred characters on Windows, never the ~13 KB encoded script it replaces.
        Assert.True(WindowsCommandLine.Join(list).Length - 7 * data.Length < 600);
        Assert.DoesNotContain("--bootstrap-key", (args with { BootstrapKey = null }).ToArguments());
    }

    [Theory]
    [InlineData("--zip")]
    [InlineData("--sha256")]
    [InlineData("--result-file")]
    public void Missing_unknown_repeated_or_relative_arguments_are_refused(string drop)
    {
        var full = new EngineInstallArgs("/x/p.zip", new string('b', 64), "/x/t", "/x/r", "/x/l", "u", "stable").ToArguments().ToList();
        var at = full.IndexOf(drop);
        var missing = full.Take(at).Concat(full.Skip(at + 2)).ToList();
        Assert.Null(EngineInstallArgs.Parse(missing, out var error));
        Assert.Contains(drop, error, StringComparison.Ordinal);

        Assert.Null(EngineInstallArgs.Parse([.. full, "--evil", "x"], out _));
        Assert.Null(EngineInstallArgs.Parse([.. full, "--zip", "/y.zip"], out _));
        Assert.Null(EngineInstallArgs.Parse([.. full, "--channel"], out _));
        var relative = full.ToList();
        relative[relative.IndexOf("--zip") + 1] = "p.zip";
        Assert.Null(EngineInstallArgs.Parse(relative, out _));
        var badSha = full.ToList();
        badSha[badSha.IndexOf("--sha256") + 1] = "nothex";
        Assert.Null(EngineInstallArgs.Parse(badSha, out _));
        Assert.Null(EngineInstallArgs.Parse(["repair"], out _));
    }

    [Theory]
    [InlineData("plain", "plain")]
    [InlineData(@"C:\Program Files\x", "\"C:\\Program Files\\x\"")]
    [InlineData(@"C:\dir with space\", "\"C:\\dir with space\\\\\"")]
    [InlineData("say \"hi\"", "\"say \\\"hi\\\"\"")]
    [InlineData("", "\"\"")]
    public void Windows_command_line_quoting_survives_CommandLineToArgvW(string value, string quoted) =>
        Assert.Equal(quoted, WindowsCommandLine.Quote(value));

    [Fact]
    public async Task A_package_that_changed_after_the_check_is_never_unpacked_or_run()
    {
        var zip = Package((EngineInstallCommand.InstallerEntry, "param([string]$Channel)"));
        var system = System_();
        var code = await EngineInstallCommand.RunAsync(Args(zip, new string('0', 64)), system, CancellationToken.None);
        Assert.Equal(1, code);
        Assert.Empty(system.Calls);
        Assert.False(Directory.Exists(Path.Combine(system.ProgramData, "Construct", "host")));
        Assert.Equal("failed", Result()["result"]!.GetValue<string>());
        Assert.Contains("changed after it was checked", Result()["message"]!.GetValue<string>(), StringComparison.Ordinal);
    }

    [Fact]
    public async Task A_good_package_is_unpacked_into_a_protected_folder_and_its_installer_run_solo()
    {
        var zip = Package((EngineInstallCommand.InstallerEntry, "param([string]$Channel = '')"), ("service/constructd.exe", "binary"));
        var system = System_();
        var old = Path.Combine(system.ProgramData, "Construct", "host");
        Directory.CreateDirectory(old);
        File.WriteAllText(Path.Combine(old, "stale.txt"), "old");
        system.Installer = _ =>
        {
            EngineInstallCommand.WriteResult(At("result.json"), "done", "");
            return 0;
        };

        Assert.Equal(0, await EngineInstallCommand.RunAsync(Args(zip) with { BootstrapKey = At("key") }, system, CancellationToken.None));

        // The service stops before its folder goes; both folders are protected before anything lands in them.
        var host = Path.Combine("Construct", "host");
        Assert.Equal(["ensure Construct", "protect Construct", "stop constructd", $"ensure {host}", "protect Construct", $"protect {host}",
            $"run {Path.Combine("Construct", "host", "scripts", "service", "host", "Install-ConstructHost.ps1")}"], system.Calls);
        Assert.False(File.Exists(Path.Combine(old, "stale.txt")));
        Assert.Equal("binary", File.ReadAllText(Path.Combine(old, "service", "constructd.exe")));
        var a = system.Arguments!.ToList();
        Assert.Contains("-Solo", a);
        Assert.Contains("-SkipIsoBuild", a);
        Assert.Equal("nightly", a[a.IndexOf("-Channel") + 1]);
        Assert.Equal(At("key"), a[a.IndexOf("-BootstrapKeyPath") + 1]);
        Assert.Equal(At("token.json"), a[a.IndexOf("-TokenFile") + 1]);
        Assert.Contains("==> Checking the inputs", File.ReadAllText(At("install.log")), StringComparison.Ordinal);
        Assert.Equal("done", Result()["result"]!.GetValue<string>());
    }

    [Fact]
    public async Task An_old_installer_gets_no_channel_and_a_silent_failure_still_leaves_a_result()
    {
        var zip = Package((EngineInstallCommand.InstallerEntry, "param([switch]$Solo)"));
        var system = System_();
        system.Installer = _ => 7;
        Assert.Equal(7, await EngineInstallCommand.RunAsync(Args(zip), system, CancellationToken.None));
        Assert.DoesNotContain("-Channel", system.Arguments!);
        Assert.Equal("The installer ended with exit code 7 and no result.", Result()["message"]!.GetValue<string>());
    }

    [Fact]
    public async Task An_entry_outside_the_folder_stops_the_install_before_the_installer_runs()
    {
        var zip = Package((EngineInstallCommand.InstallerEntry, "x"), ("../../escaped.txt", "evil"));
        var system = System_();
        Assert.Equal(1, await EngineInstallCommand.RunAsync(Args(zip), system, CancellationToken.None));
        Assert.DoesNotContain(system.Calls, c => c.StartsWith("run ", StringComparison.Ordinal));
        Assert.False(File.Exists(Path.Combine(system.ProgramData, "escaped.txt")));
        Assert.False(File.Exists(Path.Combine(system.ProgramData, "..", "escaped.txt")));
        Assert.Contains("outside its folder", Result()["message"]!.GetValue<string>(), StringComparison.Ordinal);
    }

    [Fact]
    public async Task A_link_on_the_path_is_refused()
    {
        var zip = Package((EngineInstallCommand.InstallerEntry, "x"));
        var system = System_();
        var elsewhere = At("elsewhere");
        Directory.CreateDirectory(elsewhere);
        Directory.CreateSymbolicLink(Path.Combine(system.ProgramData, "Construct"), elsewhere);
        Assert.Equal(1, await EngineInstallCommand.RunAsync(Args(zip), system, CancellationToken.None));
        Assert.Empty(system.Calls);
        Assert.Empty(Directory.EnumerateFileSystemEntries(elsewhere));
        Assert.Contains("is a link", Result()["message"]!.GetValue<string>(), StringComparison.Ordinal);

        // The same for host\ under a real Construct\.
        Directory.Delete(Path.Combine(system.ProgramData, "Construct"));
        File.Delete(At("result.json"));
        Directory.CreateDirectory(Path.Combine(system.ProgramData, "Construct"));
        Directory.CreateSymbolicLink(Path.Combine(system.ProgramData, "Construct", "host"), elsewhere);
        Assert.Equal(1, await EngineInstallCommand.RunAsync(Args(zip), system, CancellationToken.None));
        Assert.DoesNotContain("stop constructd", system.Calls);
        Assert.Empty(Directory.EnumerateFileSystemEntries(elsewhere));
        Assert.Throws<IOException>(() => EngineInstallCommand.RefuseLinks(system.ProgramData, Path.Combine(system.ProgramData, "Construct", "host", "x")));
    }

    [Fact]
    public async Task A_folder_swapped_for_a_link_after_the_early_check_is_refused_by_the_protection_itself()
    {
        var zip = Package((EngineInstallCommand.InstallerEntry, "x"));
        var system = System_();
        var elsewhere = At("elsewhere");
        Directory.CreateDirectory(elsewhere);
        var host = Path.Combine(system.ProgramData, "Construct", "host");
        // host\ does not exist at the early check; another process puts a link there before the protection runs.
        system.BeforeEnsure = directory =>
        {
            if (directory == host && !Directory.Exists(host)) Directory.CreateSymbolicLink(host, elsewhere);
        };
        Assert.Equal(1, await EngineInstallCommand.RunAsync(Args(zip), system, CancellationToken.None));
        Assert.DoesNotContain(system.Calls, c => c.StartsWith("run ", StringComparison.Ordinal));
        Assert.DoesNotContain($"protect {Path.Combine("Construct", "host")}", system.Calls);
        Assert.Empty(Directory.EnumerateFileSystemEntries(elsewhere));
        Assert.Contains("is a link", Result()["message"]!.GetValue<string>(), StringComparison.Ordinal);
    }

    [Fact]
    public void The_protected_walk_covers_each_folder_under_ProgramData_outermost_first_and_nothing_outside()
    {
        var top = At("ProgramData");
        Assert.Equal([Path.Combine(top, "Construct"), Path.Combine(top, "Construct", "host")],
            EngineInstallCommand.Components(top, Path.Combine(top, "Construct", "host") + Path.DirectorySeparatorChar));
        Assert.Throws<IOException>(() => EngineInstallCommand.Components(top, top));
        Assert.Throws<IOException>(() => EngineInstallCommand.Components(top, Path.Combine(top, "..", "elsewhere")));
        Assert.Throws<IOException>(() => EngineInstallCommand.Components(top, top + "-sibling"));
    }

    [Fact]
    public void The_reason_shown_names_what_went_wrong()
    {
        Assert.Equal("The administrator prompt was declined; the engine was not installed.", LocalEngineSetup.Reason(new Win32Exception(1223)));
        var other = LocalEngineSetup.Reason(new Win32Exception(5, "Access is denied."));
        Assert.Contains("Windows error 5", other, StringComparison.Ordinal);
        Assert.Contains("Access is denied.", other, StringComparison.Ordinal);
        Assert.Contains("InvalidOperationException: no process", LocalEngineSetup.Reason(new InvalidOperationException("no process\nmore")), StringComparison.Ordinal);
        Assert.Equal("said so", LocalEngineSetup.Reason(new AgentFailure(502, "x", "said so")));
    }
}
