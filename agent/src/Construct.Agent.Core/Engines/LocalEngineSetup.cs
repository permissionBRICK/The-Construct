using System.IO.Compression;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;
using Construct.Agent.Device;
using Construct.Agent.Update;
using Construct.Agent.Upgrade;

namespace Construct.Agent.Engines;

/// <summary>Where setting up this PC's engine stands.</summary>
/// <param name="State"><c>idle</c>, <c>running</c>, <c>done</c>, <c>failed</c> (the installer's reason in <paramref name="Message"/>) or <c>restart</c> (Windows must restart to turn on Hyper-V).</param>
/// <param name="Engine">The engine set up, once <c>done</c>.</param>
/// <param name="Progress">While it runs: one percentage and a few words (R2): downloading, installing, starting.</param>
public sealed record EngineSetupView(bool Available, string State, string? Message, string? Engine, StepProgress? Progress = null);

/// <summary>
/// The engine on this PC (5.3), set up the same way for a first run and for the one-time upgrade's engine step:
/// the host package from this device's channel, checked against the manifest's SHA-256, installed by
/// <c>Install-ConstructHost.ps1 -Solo</c> with one elevation prompt (this agent's own <c>install-engine</c>), unattended: what the
/// installer prints goes to <c>engine-install.log</c>, its outcome to <c>engine-install.json</c> (done, failed
/// with the reason, or restart). The installer writes the user's admin token into a file only this user can
/// read; it is taken into the state (protected) and deleted. Nothing restarts Windows but <see cref="RestartAsync"/>,
/// which the user's click calls, and only after the installer said a restart is needed.
/// </summary>
public sealed class LocalEngineSetup : IDisposable
{
    public const string TokenFileName = "engine-token.json";
    public const string ResultFileName = "engine-install.json";
    public const string LogFileName = "engine-install.log";

    private readonly DeviceAgent _agent;
    private readonly AgentOptions _options;
    private readonly IUpgradePlatform _platform;
    private readonly DeviceSettings _settings;
    private readonly object _gate = new();
    private Task _work = Task.CompletedTask;
    private bool _running;
    private string _state = "idle";
    private string? _message;
    private string? _engine;
    private StepProgress? _progress;

    public LocalEngineSetup(DeviceAgent agent, AgentOptions options, IUpgradePlatform platform, DeviceSettings settings)
    {
        _agent = agent;
        _options = options;
        _platform = platform;
        _settings = settings;
        Http = new HttpClient { Timeout = TimeSpan.FromMinutes(10) };
    }

    /// <summary>Downloads the manifest and the package; tests replace it.</summary>
    public HttpClient Http { get; set; }

    /// <summary>Replaces download and installer with a function that leaves the token file and returns its path; the upgrade's tests use it.</summary>
    public Func<CancellationToken, Task<string>>? Installer { get; set; }

    /// <summary>The program run elevated as <c>install-engine</c> (<see cref="EngineInstallCommand"/>): this agent's own executable.</summary>
    public string AgentExecutable { get; set; } = Environment.ProcessPath ?? "construct-agent.exe";

    /// <summary>Sees each change of the progress; tests record it.</summary>
    public Action<StepProgress>? Progressed { get; set; }

    /// <summary>How often the installer's log is read for its steps while it runs.</summary>
    public TimeSpan LogPoll { get; set; } = TimeSpan.FromSeconds(1);

    /// <summary>Whether this device can host an engine at all (Windows).</summary>
    public bool Available => _platform.CanHostEngine;

    /// <summary>The setup started from the route, awaitable.</summary>
    public Task Work
    {
        get { lock (_gate) return _work; }
    }

    private string TokenFile => Path.Combine(_options.DataDirectory, TokenFileName);

    private string ResultFile => Path.Combine(_options.DataDirectory, ResultFileName);

    private string LogFile => Path.Combine(_options.DataDirectory, LogFileName);

    public EngineSetupView View()
    {
        lock (_gate) return new EngineSetupView(Available, _running ? "running" : _state, _running ? null : _message, _engine, _running ? _progress : null);
    }

    /// <summary>
    /// Starts the setup for a first run (202): an engine this agent already added on loopback is taken as it is;
    /// otherwise the installer runs. Progress as <c>engine-setup</c> events.
    /// </summary>
    public EngineSetupView Start()
    {
        if (!Available) throw new AgentFailure(501, "not-available", "Only a Windows PC can run an engine.");
        lock (_gate)
        {
            if (_running) throw new AgentFailure(409, "engine-setup-busy", "The engine is being set up.");
            _running = true;
            _work = Task.Run(async () =>
            {
                try
                {
                    var known = _agent.EngineIdFor($"https://127.0.0.1:{_options.LocalEnginePort}");
                    if (known is null || _agent.Engines().First(e => e.Id == known) is { SignedIn: false, Enrolled: false })
                        await RunLockedAsync(null, CancellationToken.None).ConfigureAwait(false);
                    else Finish("done", null, known);
                }
                catch (Exception ex) when (Expected(ex))
                {
                    // Recorded by the run itself; the view shows it.
                }
                finally
                {
                    lock (_gate)
                    {
                        _running = false;
                        // Ended by something the run did not expect: a failure with Retry, never "running" forever.
                        if (_state == "running") { _state = "failed"; _message = "Setting up the engine failed; retry."; }
                    }

                    _agent.Events.Publish("engine-setup");
                }
            });
        }

        _agent.Events.Publish("engine-setup");
        return View();
    }

    /// <summary>
    /// The setup itself, for a caller with its own step (the upgrade): the engine's id, or an <see cref="AgentFailure"/>
    /// (<c>restart-needed</c> when Windows must restart first). <paramref name="bootstrapKey"/> is the old client's key.
    /// </summary>
    public async Task<string> RunAsync(string? bootstrapKey, CancellationToken ct)
    {
        lock (_gate)
        {
            if (_running) throw new AgentFailure(409, "engine-setup-busy", "The engine is being set up.");
            _running = true;
        }

        try
        {
            return await RunLockedAsync(bootstrapKey, ct).ConfigureAwait(false);
        }
        finally
        {
            lock (_gate)
            {
                _running = false;
                if (_state == "running") { _state = "failed"; _message = "Setting up the engine failed; retry."; }
            }

            _agent.Events.Publish("engine-setup");
        }
    }

    private async Task<string> RunLockedAsync(string? bootstrapKey, CancellationToken ct)
    {
        lock (_gate) { _state = "running"; _message = null; _engine = null; _progress = null; }
        _agent.Events.Publish("engine-setup");
        try
        {
            // A token file left by an earlier run that could not take it in is taken now, without a second prompt.
            var tokenFile = TokenFile;
            if (!File.Exists(tokenFile))
            {
                if (Installer is not null) tokenFile = await Installer(ct).ConfigureAwait(false);
                else await InstallAsync(bootstrapKey, ct).ConfigureAwait(false);
            }

            Report(Starting, "Starting");

            if (!File.Exists(tokenFile)) throw new AgentFailure(502, "engine-install-failed", "The engine installer wrote no token; see engine-install.log in the agent's folder, then retry.");
            string url, pin;
            string? token;
            try
            {
                var document = JsonNode.Parse(File.ReadAllText(tokenFile)) as JsonObject ?? throw new JsonException();
                url = document["url"]?.GetValue<string>() ?? $"https://127.0.0.1:{_options.LocalEnginePort}";
                pin = (document["certificateSha256"]?.GetValue<string>() ?? "").Replace(":", "", StringComparison.Ordinal);
                token = document["token"]?.GetValue<string>();
            }
            catch (Exception ex) when (ex is JsonException or InvalidOperationException)
            {
                File.Delete(tokenFile);
                throw new AgentFailure(502, "engine-install-failed", "The engine's token file is not readable; retry.");
            }

            // Only an engine on this PC: the file names loopback, as the solo installer writes it.
            if (!Uri.TryCreate(url, UriKind.Absolute, out var parsed) || !parsed.IsLoopback)
            {
                File.Delete(tokenFile);
                throw new AgentFailure(502, "engine-install-failed", "The engine's token file names no engine on this PC.");
            }

            // Kept until the engine took it: a retry while the new engine still starts needs no second prompt.
            var id = (await _agent.AddEngineAsync(url, pin, "This PC", token, ct).ConfigureAwait(false)).Id;
            File.Delete(tokenFile);
            Finish("done", null, id);
            return id;
        }
        catch (AgentFailure failure) when (failure.Code == "restart-needed")
        {
            Finish("restart", failure.Message, null);
            throw;
        }
        catch (Exception ex) when (Expected(ex))
        {
            Finish("failed", Reason(ex), null);
            throw;
        }
    }

    private const int Downloaded = 55;
    private const int Installed = 90;
    private const int Starting = 92;

    /// <summary>The installer's steps (<c>==&gt; </c> lines) a solo install prints, for the bar while it runs.</summary>
    private const int InstallerSteps = 12;

    /// <summary>A new percentage or words: kept for the view and told to the UI (only on a change).</summary>
    private void Report(int percent, string label)
    {
        var next = new StepProgress(Math.Clamp(percent, 0, 100), label);
        lock (_gate)
        {
            if (_progress == next) return;
            _progress = next;
        }

        Progressed?.Invoke(next);
        _agent.Events.Publish("engine-setup");
    }

    /// <summary>Where the elevated install is, from its log: each step it began moves the bar from downloaded to installed.</summary>
    public static int InstallPercent(string log)
    {
        var steps = 0;
        for (var at = log.IndexOf("==> ", StringComparison.Ordinal); at >= 0; at = log.IndexOf("==> ", at + 4, StringComparison.Ordinal)) steps++;
        return Downloaded + (Installed - Downloaded) * Math.Min(steps, InstallerSteps) / InstallerSteps;
    }

    /// <summary>Reads the installer's log while the elevated part runs; a log the installer holds is read the next time.</summary>
    private async Task FollowLogAsync(CancellationToken ct)
    {
        while (!ct.IsCancellationRequested)
        {
            try
            {
                await Task.Delay(LogPoll, ct).ConfigureAwait(false);
                if (!File.Exists(LogFile)) continue;
                await using var stream = new FileStream(LogFile, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
                using var reader = new StreamReader(stream);
                Report(InstallPercent(await reader.ReadToEndAsync(ct).ConfigureAwait(false)), "Installing");
            }
            catch (OperationCanceledException)
            {
                return;
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
            }
        }
    }

    internal static bool Expected(Exception ex) => ex is AgentFailure or HttpRequestException or IOException or JsonException or InvalidDataException
        or UnauthorizedAccessException or TaskCanceledException or InvalidOperationException or System.ComponentModel.Win32Exception;

    private void Finish(string state, string? message, string? engine)
    {
        lock (_gate) { _state = state; _message = message; _engine = engine; }
    }

    /// <summary>The reason the view shows: a declined prompt in plain words, and otherwise what actually went wrong.</summary>
    internal static string Reason(Exception ex) => ex switch
    {
        AgentFailure => ex.Message,
        System.ComponentModel.Win32Exception { NativeErrorCode: 1223 } => "The administrator prompt was declined; the engine was not installed.",
        System.ComponentModel.Win32Exception win32 => $"Setting up the engine failed (Windows error {win32.NativeErrorCode}: {OneLine(win32.Message)}); retry.",
        _ => $"Setting up the engine failed ({ex.GetType().Name}: {OneLine(ex.Message)}); retry.",
    };

    private static string OneLine(string text) => text.Split('\n', 2)[0].Trim();

    /// <summary>Restarts Windows, at the user's click, when the installer said Hyper-V needs it.</summary>
    public async Task RestartAsync(CancellationToken ct)
    {
        lock (_gate)
            if (_running || _state != "restart") throw new AgentFailure(409, "no-restart-needed", "Nothing here needs Windows to restart.");
        await _platform.RestartWindowsAsync(ct).ConfigureAwait(false);
    }

    /// <summary>
    /// A device channel change follows to this PC's engine (F17): its update settings take the device's channel, so the
    /// next update brings both from the same channel. No engine on this PC, or one that does not take it: nothing else
    /// changes, and the device's own change stands.
    /// </summary>
    public async Task FollowChannelAsync(string channel, CancellationToken ct)
    {
        if (_agent.EngineIdFor($"https://127.0.0.1:{_options.LocalEnginePort}") is not { } engine) return;
        var engines = new AgentEngines(_agent);
        try
        {
            if ((await engines.GetAsync(engine, "host/config", ct).ConfigureAwait(false))?["updates"] is not JsonObject updates
                || updates["channel"]?.GetValue<string>() == channel) return;
            var section = new JsonObject
            {
                ["repository"] = updates["repository"]?.DeepClone(), ["channel"] = channel,
                ["drainTimeoutMinutes"] = updates["drainTimeoutMinutes"]?.DeepClone(), ["healthTimeoutSeconds"] = updates["healthTimeoutSeconds"]?.DeepClone(),
                ["auto"] = updates["auto"]?.DeepClone(), ["expectedUpdatedAt"] = updates["updatedAt"]?.DeepClone(),
            };
            await engines.SendAsync(engine, HttpMethod.Put, "host/config", new JsonObject { ["updates"] = section }, ct).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is AgentFailure or HttpRequestException or TaskCanceledException or JsonException or InvalidOperationException)
        {
            // An engine that is away or refuses: it keeps its channel; the Host page shows it.
        }
    }

    public void Dispose() => Http.Dispose();

    private async Task InstallAsync(string? bootstrapKey, CancellationToken ct)
    {
        if (!Available) throw new AgentFailure(501, "not-available", "Only a Windows PC can run an engine.");
        var channel = _settings.Read().Channel;
        var manifestUrl = AgentUpdater.ManifestUrl(channel, AgentUpdater.DefaultRepository) ?? throw new AgentFailure(400, "invalid-channel", "The device's channel is not usable.");
        var manifest = JsonNode.Parse(await Http.GetStringAsync(manifestUrl, ct).ConfigureAwait(false)) as JsonObject
            ?? throw new AgentFailure(502, "manifest-unavailable", "The channel manifest could not be read.");
        var asset = manifest["payloadAsset"]?.GetValue<string>();
        var sha = manifest["payloadSha256"]?.GetValue<string>();
        var tag = manifest["releaseTag"]?.GetValue<string>();
        if (asset is null || sha is null || tag is null || asset.Contains('/') || asset.Contains('\\') || sha.Length != 64 || !sha.All(Uri.IsHexDigit))
            throw new AgentFailure(502, "manifest-invalid", "The channel manifest names no host package.");
        var url = channel is "stable" or "nightly"
            ? new Uri($"https://github.com/{AgentUpdater.DefaultRepository}/releases/download/{tag}/{Uri.EscapeDataString(asset)}")
            : new Uri(manifestUrl, Uri.EscapeDataString(asset));
        var zip = Path.Combine(_options.DataDirectory, "engine-package.zip");
        try
        {
            // ConstructSetup.exe downloads it for a move (it knows the old install runs a VM here): reused when it is this one.
            var have = false;
            if (File.Exists(zip))
                await using (var kept = File.OpenRead(zip))
                    have = Convert.ToHexStringLower(await SHA256.HashDataAsync(kept, ct).ConfigureAwait(false)).Equals(sha, StringComparison.OrdinalIgnoreCase);
            Report(have ? Downloaded : 0, "Downloading engine");
            if (!have)
            {
                await using (var file = File.Create(zip))
                {
                    using var response = await Http.GetAsync(url, HttpCompletionOption.ResponseHeadersRead, ct).ConfigureAwait(false);
                    response.EnsureSuccessStatusCode();
                    var total = response.Content.Headers.ContentLength;
                    await using var body = await response.Content.ReadAsStreamAsync(ct).ConfigureAwait(false);
                    var buffer = new byte[81920];
                    long copied = 0;
                    int read;
                    while ((read = await body.ReadAsync(buffer, ct).ConfigureAwait(false)) > 0)
                    {
                        await file.WriteAsync(buffer.AsMemory(0, read), ct).ConfigureAwait(false);
                        copied += read;
                        if (total is > 0) Report((int)(Downloaded * Math.Min(copied, total.Value) / total.Value), "Downloading engine");
                    }
                }
            }

            await using (var check = File.OpenRead(zip))
                if (!Convert.ToHexStringLower(await SHA256.HashDataAsync(check, ct).ConfigureAwait(false)).Equals(sha, StringComparison.OrdinalIgnoreCase))
                    throw new AgentFailure(502, "package-mismatch", "The host package does not match the SHA-256 in the channel manifest.");
            using (var archive = ZipFile.OpenRead(zip))
                if (archive.GetEntry("scripts/service/host/Install-ConstructHost.ps1") is null) throw new AgentFailure(502, "package-invalid", "The host package has no installer.");

            File.Delete(ResultFile);
            File.Delete(LogFile);
            var install = new EngineInstallArgs(zip, sha.ToLowerInvariant(), TokenFile, ResultFile, LogFile,
                Environment.UserDomainName + "\\" + Environment.UserName, channel, bootstrapKey);
            Report(Downloaded, "Installing");
            int exit;
            using (var follow = CancellationTokenSource.CreateLinkedTokenSource(ct))
            {
                var log = FollowLogAsync(follow.Token);
                try
                {
                    // The agent's own executable, elevated, with short explicit arguments (EngineInstallCommand).
                    exit = await _platform.RunElevatedAsync(AgentExecutable, install.ToArguments(), ct).ConfigureAwait(false);
                }
                finally
                {
                    await follow.CancelAsync().ConfigureAwait(false);
                    await log.ConfigureAwait(false);
                }
            }

            ReadResult(exit);
            Report(Installed, "Installing");
        }
        finally
        {
            File.Delete(zip);
        }
    }

    /// <summary>The installer's outcome: done, or an <see cref="AgentFailure"/> with its reason (<c>restart-needed</c> for a restart).</summary>
    private void ReadResult(int exit)
    {
        JsonObject? result = null;
        try
        {
            if (File.Exists(ResultFile)) result = JsonNode.Parse(File.ReadAllText(ResultFile)) as JsonObject;
        }
        catch (JsonException)
        {
        }

        var message = result?["message"] is JsonValue m && m.TryGetValue<string>(out var text) && text.Length > 0 ? text : null;
        switch (result?["result"] is JsonValue r && r.TryGetValue<string>(out var outcome) ? outcome : null)
        {
            case "done": return;
            case "restart": throw new AgentFailure(409, "restart-needed", message ?? "Windows must restart to turn on Hyper-V.");
            case "failed": throw new AgentFailure(502, "engine-install-failed", message ?? "The engine installer failed; see engine-install.log in the agent's folder.");
            default:
                throw new AgentFailure(502, "engine-install-failed", exit == 0
                    ? "The engine installer gave no result; see engine-install.log in the agent's folder."
                    : $"The engine installer ended with exit code {exit}; see engine-install.log in the agent's folder.");
        }
    }
}
