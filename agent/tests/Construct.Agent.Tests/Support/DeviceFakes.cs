using System.Collections.Concurrent;
using System.Text.Json.Nodes;
using Construct.Agent.Device;
using Construct.Agent.Update;
using Construct.Companion.Core.Abstractions;
using Construct.Companion.Fakes;

namespace Construct.Agent.Tests.Support;

/// <summary>A device with a temporary home and recorded OS calls; features are switched on per test.</summary>
public sealed class FakePlatform : IDevicePlatform, IAgentLauncher, IDisposable
{
    public FakePlatform()
    {
        Home = Path.Combine(Path.GetTempPath(), "agent-test-home-" + Guid.NewGuid().ToString("n"));
        Directory.CreateDirectory(Home);
        VsCodeUserDirectory = Path.Combine(Home, "Code", "User");
    }

    public string Name { get; init; } = "fake";

    public string Home { get; }

    public string? VsCodeUserDirectory { get; }

    public string SshExecutable => "ssh";


    public IToastRaiser? Notifications { get; init; }

    public IAudioCapture? Microphone { get; set; }

    public IShareMapper? Shares { get; init; }

    public ConcurrentQueue<string> Opened { get; } = new();

    public ConcurrentQueue<string> Launched { get; } = new();

    /// <summary>The surfaces each launch was asked to open.</summary>
    public ConcurrentQueue<string[]> LaunchedSurfaces { get; } = new();

    public Task OpenAsync(string uri, CancellationToken ct)
    {
        Opened.Enqueue(uri);
        return Task.CompletedTask;
    }

    public Task OpenTerminalAsync(string alias, CancellationToken ct)
    {
        Opened.Enqueue("terminal:" + alias);
        return Task.CompletedTask;
    }

    /// <summary>The platform has a file manager; the paths it was asked to show go to <see cref="Opened"/> as <c>folder:&lt;path&gt;</c>.</summary>
    public bool FileManager { get; set; }

    public Task OpenFolderAsync(string path, CancellationToken ct)
    {
        if (!FileManager) return Task.FromException(NotAvailable.Feature("Opening the log"));
        Opened.Enqueue("folder:" + path);
        return Task.CompletedTask;
    }

    /// <summary>
    /// What the save dialog does: null (the default) has none (not available); else it answers the chosen path, or
    /// null for a cancel. Saved files go to <see cref="Saved"/>.
    /// </summary>
    public Func<string, string?>? SaveDialog { get; set; }

    public ConcurrentQueue<(string Name, string Content, string? FilterLabel, string? Extension, string Path)> Saved { get; } = new();

    public Task<SaveFileResult> SaveTextFileAsync(string suggestedName, string content, string? filterLabel, string? extension, CancellationToken ct)
    {
        if (SaveDialog is null) return Task.FromException<SaveFileResult>(NotAvailable.Feature("Saving a file"));
        if (SaveDialog(suggestedName) is not { } path) return Task.FromResult(SaveFileResult.Cancel);
        Saved.Enqueue((suggestedName, content, filterLabel, extension, path));
        return Task.FromResult(SaveFileResult.At(path));
    }

    public Task<string?> PickSavePathAsync(string suggestedName, string? filterLabel, string? extension, CancellationToken ct)
    {
        if (SaveDialog is null) return Task.FromException<string?>(NotAvailable.Feature("A save dialog"));
        Picked.Enqueue(("save:" + suggestedName, filterLabel, extension));
        return Task.FromResult(SaveDialog(suggestedName));
    }

    /// <summary>What the open dialog does: null (the default) has none (not available); else it answers the chosen path, or null for a cancel.</summary>
    public Func<string?>? OpenDialog { get; set; }

    /// <summary>Each save and open dialog shown: <c>save:&lt;suggested name&gt;</c> or <c>open</c>, with its filter.</summary>
    public ConcurrentQueue<(string Dialog, string? FilterLabel, string? Extension)> Picked { get; } = new();

    public Task<string?> PickOpenPathAsync(string? filterLabel, string? extension, CancellationToken ct)
    {
        if (OpenDialog is null) return Task.FromException<string?>(NotAvailable.Feature("An open dialog"));
        Picked.Enqueue(("open", filterLabel, extension));
        return Task.FromResult(OpenDialog());
    }

    /// <summary>Construct's patched T3 Code desktop app is installed here.</summary>
    public bool T3Desktop { get; set; }

    public Task<bool> OpenT3DesktopAsync(string? link, CancellationToken ct)
    {
        if (T3Desktop) Opened.Enqueue(link is null ? "t3-desktop" : "t3-desktop " + link);
        return Task.FromResult(T3Desktop);
    }

    public ConcurrentQueue<(string VmName, string Pem)> TrustedT3Cas { get; } = new();

    public Task TrustT3CaAsync(string vmName, string pem, CancellationToken ct)
    {
        TrustedT3Cas.Enqueue((vmName, pem));
        return Task.CompletedTask;
    }

    public bool? StartWithOs { get; private set; } = false;

    public void SetStartWithOs(bool on, string executable) => StartWithOs = on;

    public Task LaunchAsync(string executable, IReadOnlyList<string> surfaces, CancellationToken ct)
    {
        Launched.Enqueue(executable);
        LaunchedSurfaces.Enqueue([.. surfaces]);
        return Task.CompletedTask;
    }

    public void Dispose()
    {
        try { Directory.Delete(Home, true); }
        catch (IOException) { }
    }
}

/// <summary>
/// Engines answering from a route table (<c>"GET vms"</c> → JSON), recording every call. A route that is
/// not in the table answers 404, so a test sees any call it did not expect.
/// </summary>
public sealed class FakeEngines : IDeviceEngines
{
    private readonly ConcurrentDictionary<string, Func<JsonNode?, Task<JsonNode?>>> _routes = new();

    public List<EngineView> Engines { get; } = [];

    public ConcurrentQueue<(string Engine, string Call, JsonNode? Body)> Calls { get; } = new();

    /// <param name="known">False: the engine's own id is not known (an engine on the old stack never tells it).</param>
    public FakeEngines Add(string id, string url = "https://engine.test", bool known = true)
    {
        Engines.Add(new EngineView(id, id, url, new string('A', 64), known ? "engine-" + id : null, known, !known, false));
        return this;
    }

    /// <summary>Answers <c>"{METHOD} {path}"</c> on <paramref name="engine"/>; the handler gets the body.</summary>
    public FakeEngines On(string engine, string call, Func<JsonNode?, JsonNode?> answer) => OnAsync(engine, call, body => Task.FromResult(answer(body)));

    /// <summary>As <see cref="On(string, string, Func{JsonNode?, JsonNode?})"/>, with an answer that may come late.</summary>
    public FakeEngines OnAsync(string engine, string call, Func<JsonNode?, Task<JsonNode?>> answer)
    {
        _routes[engine + " " + call] = answer;
        return this;
    }

    public FakeEngines On(string engine, string call, string json) => On(engine, call, _ => JsonNode.Parse(json));

    public IReadOnlyList<EngineView> List() => Engines;

    public Task<JsonNode?> SendAsync(string engine, HttpMethod method, string path, JsonNode? body, CancellationToken ct)
    {
        var call = method.Method + " " + path;
        Calls.Enqueue((engine, call, body?.DeepClone()));
        if (!_routes.TryGetValue(engine + " " + call, out var answer)) throw new AgentFailure(404, "not-found", "No such route on the fake engine: " + call);
        return answer(body);
    }

    public string[] CallsTo(string engine) => Calls.Where(c => c.Engine == engine).Select(c => c.Call).ToArray();
}

/// <summary>Supervised processes that start their child once and report it up at once, keeping what was spawned.</summary>
public sealed class SpawningProcesses : IRuntimeProcesses
{
    public ConcurrentQueue<Session> Sessions { get; } = new();

    public ISupervisedProcess Start(Func<CancellationToken, IRunningProcess> spawn, ProcessSupervisionOptions options,
        Action<SupervisedProcessState> changed, Func<string, CancellationToken, Task>? output = null)
    {
        var session = new Session(spawn(CancellationToken.None), changed, output);
        Sessions.Enqueue(session);
        return session;
    }

    public sealed class Session(IRunningProcess child, Action<SupervisedProcessState> changed, Func<string, CancellationToken, Task>? output) : ISupervisedProcess
    {
        private readonly TaskCompletionSource _done = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public IRunningProcess Child { get; } = child;

        public SupervisedProcessState State { get; private set; } = new("up");

        public Task<bool> FirstAttempt => Task.FromResult(true);

        public Task Completion => _done.Task;

        public bool Disposed { get; private set; }

        public Task EmitAsync(string chunk) => output?.Invoke(chunk, CancellationToken.None) ?? Task.CompletedTask;

        public async ValueTask DisposeAsync()
        {
            Disposed = true;
            State = new("stopped");
            changed(State);
            await Child.DisposeAsync();
            _done.TrySetResult();
        }
    }
}

/// <summary>Device services built from fakes: the real VM links, actions, updater and "update everything".</summary>
public sealed class FakeDevice : IAsyncDisposable
{
    public FakeDevice(string dataDirectory, FakeEngines? engines = null, FakePlatform? platform = null, HttpMessageHandler? channel = null,
        string? running = null, string version = "1.0.0+" + "1111111111111111111111111111111111111111")
    {
        Engines = engines ?? new FakeEngines();
        Platform = platform ?? new FakePlatform();
        Directory.CreateDirectory(dataDirectory);
        Options = new AgentOptions { DataDirectory = dataDirectory, Version = version };
        Settings = new DeviceSettings(Path.Combine(dataDirectory, "device.json"));
        var ssh = new SshClientConfig(Platform);
        Links = new VmLinks(Engines, Platform, ssh, Settings, (target, key) =>
        {
            var transport = new FakeSshTransport();
            // A try of the device key on a VM whose alias names another one; it logs in when the test says so.
            if (key == ssh.DeviceKeyPath && ssh.KeyFor(target.Alias) != key)
            {
                transport.ScriptHandler = (script, _) => { ProbeScripts.Enqueue(script); return Task.FromResult(new ProcessResult(DeviceKeyWorks ? 0 : 255)); };
                KeyProbes.Enqueue(target.Vm);
                return transport;
            }

            Transports[target.Engine + "/" + target.Vm] = transport;
            LinkKeys[target.Engine + "/" + target.Vm] = key;
            return transport;
        }, Processes, new FakeAudioServerFactory(), new SystemClock(TimeProvider.System), null);
        Install = new AgentInstall(dataDirectory, "construct-agent");
        UpdateEverything? everything = null;
        Updater = new AgentUpdater(Options, Install, Settings, new HttpClient(channel ?? new StaticHandler()), "agentLinux",
            () => Busy ?? (everything?.Running == true ? "the update of hosts and VMs" : null), Platform, () => Stopped++, () => { })
            { Running = running, IdlePoll = TimeSpan.FromMilliseconds(50), IdleLimit = TimeSpan.FromSeconds(2) };
        Everything = new UpdateEverything(Engines, Updater, () => { }, TimeProvider.System) { PollInterval = TimeSpan.FromMilliseconds(20), HostUpdateLimit = TimeSpan.FromSeconds(5), ReadyLimit = TimeSpan.FromSeconds(1) };
        everything = Everything;
        Services = new DeviceServices(Platform, Settings, ssh, Links, Updater, Everything, Engines);
    }

    public FakeEngines Engines { get; }

    public FakePlatform Platform { get; }

    public AgentOptions Options { get; }

    public DeviceSettings Settings { get; }

    public SpawningProcesses Processes { get; } = new();

    public ConcurrentDictionary<string, FakeSshTransport> Transports { get; } = new();

    /// <summary>The key each VM's link dials with.</summary>
    public ConcurrentDictionary<string, string> LinkKeys { get; } = new();

    /// <summary>The VMs the device key was tried on.</summary>
    public ConcurrentQueue<string> KeyProbes { get; } = new();

    /// <summary>What the device-key probes ran on the VMs.</summary>
    public ConcurrentQueue<string> ProbeScripts { get; } = new();

    /// <summary>Whether the device key logs in on the VMs.</summary>
    public bool DeviceKeyWorks { get; set; }

    public VmLinks Links { get; }

    public AgentInstall Install { get; }

    public AgentUpdater Updater { get; }

    public UpdateEverything Everything { get; }

    public DeviceServices Services { get; }

    public int Stopped { get; private set; }

    /// <summary>What the agent is busy with, as the updater sees it; null: idle.</summary>
    public string? Busy { get; set; }

    public async ValueTask DisposeAsync()
    {
        await Services.DisposeAsync();
        Platform.Dispose();
    }

    /// <summary>Answers nothing: a test that reaches the network through it fails.</summary>
    public sealed class StaticHandler(Func<HttpRequestMessage, HttpResponseMessage>? answer = null) : HttpMessageHandler
    {
        public List<Uri> Requests { get; } = [];

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            lock (Requests) Requests.Add(request.RequestUri!);
            return Task.FromResult(answer?.Invoke(request) ?? new HttpResponseMessage(System.Net.HttpStatusCode.NotFound));
        }
    }

    /// <summary>Waits until <paramref name="done"/> holds.</summary>
    public static async Task WaitAsync(Func<bool> done, string what, TimeSpan? timeout = null)
    {
        var until = DateTime.UtcNow + (timeout ?? TimeSpan.FromSeconds(10));
        while (!done())
        {
            Assert.True(DateTime.UtcNow < until, "Timed out waiting for " + what);
            await Task.Delay(20);
        }
    }
}
