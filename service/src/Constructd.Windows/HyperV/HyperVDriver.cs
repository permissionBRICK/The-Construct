using System.Text.Json;
using Constructd.Core.Abstractions;
using Constructd.Core.Configuration;
using Constructd.Core.Domain;
using Constructd.Core.Logic;
using Constructd.Windows.Internal;
using Microsoft.Extensions.Logging;

namespace Constructd.Windows.HyperV;

/// <summary>
/// A driver operation did not succeed. The message is composed here and names only the operation and
/// the VM — never the script, the stderr or a path — because it is what reaches the job error, the
/// audit trail and the API response (<see cref="SafeError"/>).
/// </summary>
public sealed class HypervisorOperationException(
    string operation,
    string vmName,
    string? detail = null,
    string? failureCode = null,
    long? neededBytes = null,
    long? freeBytes = null)
    : Exception(
        vmName.Length == 0
            ? $"The Hyper-V driver failed during '{operation}'."
            : $"The Hyper-V driver failed during '{operation}' for VM '{vmName}'."), IConstructdError, ICodedDriverFailure
{
    public string Operation { get; } = operation;

    public string VmName { get; } = vmName;

    /// <summary>
    /// How it failed, in this service's own words (an exit code, a timeout, "not the expected
    /// envelope"). Never the child's output: see <see cref="HyperVDriver"/>'s failure handling.
    /// </summary>
    public string? Detail { get; } = detail;

    public string? FailureCode { get; } = failureCode;

    public long? NeededBytes { get; } = neededBytes;

    public long? FreeBytes { get; } = freeBytes;
}

/// <summary>
/// <see cref="IHypervisorDriver"/> on top of the PowerShell driver contract (<c>docs/drivers.md</c>):
/// every operation runs
/// <c>powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand …</c>, and the
/// script dot-sources the driver's own <c>hyperv\HyperV.Driver.ps1</c> (<see cref="HyperVScripts"/>)
/// and calls the contract function there.
/// </summary>
public sealed class HyperVDriver : IHypervisorDriver, IVmCpuDriver, IVmMemoryDriver, IVmNestedDriver, IVmFactsDriver, IVmHostStartDriver, IVmStorageDriver, IVmCheckpointsDriver
{
    /// <summary>Moving a large VHDX across drives can take a while.</summary>
    private static readonly TimeSpan MoveStorageTimeout = TimeSpan.FromHours(2);

    public async Task<VmStorageMoveResult> MoveStorageAsync(string name, string destinationDirectory, IProgress<string>? progress, CancellationToken ct)
    {
        var value = await RunAsync("move-storage", name, HyperVScript.MoveStorage(name, destinationDirectory), MoveStorageTimeout, progress, ct)
            .ConfigureAwait(false);
        if (value.ValueKind != JsonValueKind.Object) throw Fail("move-storage", name, "the driver reported no storage move result");
        string? Text(string key) => value.TryGetProperty(key, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;
        var oldPath = Text("OldDiskPath");
        var newPath = Text("NewDiskPath");
        var newVolume = Text("NewVolume");
        if (string.IsNullOrWhiteSpace(oldPath) || string.IsNullOrWhiteSpace(newPath) || string.IsNullOrWhiteSpace(newVolume))
            throw Fail("move-storage", name, "the driver reported incomplete disk paths");
        var moved = ReadBool(value, "Moved");
        return new VmStorageMoveResult(oldPath, newPath, newVolume, moved);
    }
    public async Task<HypervisorVmFacts?> GetFactsAsync(string name, CancellationToken ct)
    {
        var value = await RunAsync("vm-facts", name, HyperVScript.GetFacts(name), ShortTimeout, null, ct);
        if (value.ValueKind != JsonValueKind.Object) return null;
        string? Text(string key) => value.TryGetProperty(key, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;
        long Number(string key) => value.TryGetProperty(key, out var v) && v.TryGetInt64(out var n) ? n : 0;
        if (Text("Id") is not { Length: > 0 } id) throw Fail("vm-facts", name, "the driver reported no VM id");
        return new HypervisorVmFacts(id, MapState(Text("State")), (int)Number("Cpu"), Number("MemoryBytes"), Number("DiskBytes"),
            Text("BiosGuid") is { Length: > 0 } bios ? bios : null);
    }

    public async Task<bool> GetNestedAsync(string name, CancellationToken ct) =>
        (await RunAsync("get-nested", name, HyperVScript.GetNested(name), ShortTimeout, null, ct)).GetBoolean();

    public async Task SetNestedAsync(string name, bool enabled, CancellationToken ct) =>
        await RunAsync("set-nested", name, HyperVScript.SetNested(name, enabled), ShortTimeout, null, ct);

    public async Task<bool> GetAutomaticCheckpointsAsync(string name, CancellationToken ct) =>
        (await RunAsync("get-checkpoints", name, HyperVScript.GetAutomaticCheckpoints(name), ShortTimeout, null, ct)).GetBoolean();

    public async Task SetAutomaticCheckpointsAsync(string name, bool enabled, CancellationToken ct) =>
        await RunAsync("set-checkpoints", name, HyperVScript.SetAutomaticCheckpoints(name, enabled), ShortTimeout, null, ct);

    public async Task SetStartWithHostAsync(string name, bool enabled, CancellationToken ct) =>
        await RunAsync("set-start-with-host", name, HyperVScript.SetStartWithHost(name, enabled), ShortTimeout, null, ct);

    public async Task SetMemoryAsync(string name, int ramGb, CancellationToken ct) =>
        await RunAsync("set-memory", name, HyperVScript.SetMemory(name, ramGb), ShortTimeout, null, ct);

    public async Task SetCpuCountAsync(string name, int cpus, CancellationToken ct) =>
        await RunAsync("set-cpu", name, HyperVScript.SetCpuCount(name, cpus), ShortTimeout, null, ct);
    /// <summary>Enough for a create with a fresh VHD, well short of leaving a hung process forever.</summary>
    private static readonly TimeSpan CreateTimeout = TimeSpan.FromMinutes(30);

    /// <summary>Removal merges checkpoint disks, which the lib waits out.</summary>
    private static readonly TimeSpan RemoveTimeout = TimeSpan.FromMinutes(30);

    /// <summary>A power change or a query is a handful of cmdlets.</summary>
    private static readonly TimeSpan ShortTimeout = TimeSpan.FromMinutes(5);

    private readonly IProcessRunner _processes;
    private readonly ConstructdOptions _options;
    private readonly ILogger<HyperVDriver> _logger;
    private readonly IHostConfigStore? _config;
    private readonly Lock _capabilityGate = new();
    private DriverCapabilities? _capabilities;

    public HyperVDriver(IProcessRunner processes, ConstructdOptions options, ILogger<HyperVDriver> logger, IHostConfigStore? config = null)
    {
        ArgumentNullException.ThrowIfNull(processes);
        ArgumentNullException.ThrowIfNull(options);
        ArgumentNullException.ThrowIfNull(logger);

        _processes = processes;
        _options = options;
        _logger = logger;
        _config = config;
    }

    /// <summary>
    /// Capabilities come from <c>Get-ConstructDriverCapabilities</c> and are cached after the first
    /// successful read — they describe the backend, which does not change while the service runs. A
    /// failed probe is <em>not</em> cached and reports nothing supported, so a transient Hyper-V outage
    /// makes the service refuse the capability-gated operations (suspend) rather than promise them.
    /// </summary>
    public DriverCapabilities Capabilities
    {
        get
        {
            lock (_capabilityGate)
            {
                if (_capabilities is { } cached)
                {
                    return cached;
                }

                try
                {
                    // The interface exposes capabilities as a property, so this one call is synchronous.
                    // Task.Run keeps it off whatever context the caller is on, and it happens at most
                    // once per service lifetime.
                    var value = Task.Run(() => RunAsync(
                        "capabilities",
                        vmName: string.Empty,
                        HyperVScript.GetCapabilities(),
                        ShortTimeout,
                        progress: null,
                        CancellationToken.None)).GetAwaiter().GetResult();

                    // 'vmconnect' for hyperv-local; a URL is what a Proxmox-style backend would report.
                    var console = value.ValueKind == JsonValueKind.Object &&
                                  value.TryGetProperty("Console", out var consoleValue) &&
                                  consoleValue.ValueKind == JsonValueKind.String
                        ? consoleValue.GetString()
                        : null;

                    _capabilities = new DriverCapabilities(
                        Checkpoints: ReadBool(value, "Checkpoints"),
                        Suspend: ReadBool(value, "Suspend"),
                        Console: DriverConsole.Parse(console));

                    return _capabilities;
                }
                catch (Exception ex)
                {
                    // Only the safe description: this runs on a request path.
                    _logger.LogError(
                        "Could not read the hypervisor driver capabilities ({Error}); reporting none until it answers.",
                        SafeError.Describe(ex));

                    return new DriverCapabilities(Checkpoints: false, Suspend: false, Console: DriverConsole.None);
                }
            }
        }
    }

    public async Task CreateVmAsync(
        VmDescriptor descriptor,
        IProgress<string>? progress,
        CancellationToken cancellationToken)
    {
        ArgumentNullException.ThrowIfNull(descriptor);

        var vhdPath = await VhdPathForAsync(descriptor.Name, cancellationToken).ConfigureAwait(false);
        var script = HyperVScript.CreateVm(
            descriptor,
            _options.SwitchName,
            vhdPath);

        await RunAsync("create-vm", descriptor.Name, script, CreateTimeout, progress, cancellationToken)
            .ConfigureAwait(false);
    }

    public async Task RemoveVmAsync(string name, IProgress<string>? progress, CancellationToken cancellationToken) =>
        await RunAsync(
            "remove-vm",
            name,
            HyperVScript.RemoveVm(name),
            RemoveTimeout,
            progress,
            cancellationToken).ConfigureAwait(false);

    public async Task StartAsync(string name, CancellationToken cancellationToken) =>
        await RunAsync(
            "start-vm",
            name,
            HyperVScript.StartVm(name),
            ShortTimeout,
            progress: null,
            cancellationToken).ConfigureAwait(false);

    public async Task StopAsync(string name, CancellationToken cancellationToken) =>
        await RunAsync(
            "stop-vm",
            name,
            HyperVScript.StopVm(name),
            ShortTimeout,
            progress: null,
            cancellationToken).ConfigureAwait(false);

    public async Task SaveAsync(string name, CancellationToken cancellationToken) =>
        await RunAsync(
            "save-vm",
            name,
            HyperVScript.SaveVm(name),
            ShortTimeout,
            progress: null,
            cancellationToken).ConfigureAwait(false);

    public async Task<VmState> GetStateAsync(string name, CancellationToken cancellationToken)
    {
        var value = await RunAsync(
            "get-state",
            name,
            HyperVScript.GetState(name),
            ShortTimeout,
            progress: null,
            cancellationToken).ConfigureAwait(false);

        return MapState(value.ValueKind == JsonValueKind.String ? value.GetString() : null);
    }

    /// <summary>
    /// The contract's state enum (<c>docs/drivers.md</c> §3.2) mapped onto <see cref="VmState"/>.
    /// Anything unrecognized is <see cref="VmState.Unknown"/> — "can't tell", never "not installed".
    /// </summary>
    public static VmState MapState(string? state) => state?.Trim().ToLowerInvariant() switch
    {
        "running" => VmState.Running,
        "off" => VmState.Off,
        "paused" => VmState.Paused,
        "saved" => VmState.Saved,
        "absent" => VmState.Absent,
        _ => VmState.Unknown,
    };

    public async Task<Endpoint?> GetEndpointAsync(string name, CancellationToken cancellationToken)
    {
        var value = await RunAsync(
            "get-endpoint",
            name,
            HyperVScript.GetEndpoint(name),
            ShortTimeout,
            progress: null,
            cancellationToken).ConfigureAwait(false);

        if (value.ValueKind != JsonValueKind.Object ||
            !value.TryGetProperty("SshHost", out var host) ||
            host.ValueKind != JsonValueKind.String ||
            string.IsNullOrWhiteSpace(host.GetString()))
        {
            return null;
        }

        var port = value.TryGetProperty("SshPort", out var portValue) && portValue.TryGetInt32(out var parsed)
            ? parsed
            : 22;

        return new Endpoint(host.GetString()!, port);
    }

    public async Task<bool> WaitReachableAsync(
        string name,
        TimeSpan timeout,
        IProgress<string>? progress,
        CancellationToken cancellationToken)
    {
        var seconds = Math.Max(1, (int)Math.Min(timeout.TotalSeconds, 86400));

        var value = await RunAsync(
            "wait-reachable",
            name,
            HyperVScript.WaitReachable(name, seconds),
            // The script is meant to sit there for the whole wait; the process timeout is the wait plus
            // the driver's settle window and a margin, so only a genuinely stuck child is killed.
            timeout + TimeSpan.FromMinutes(5),
            progress,
            cancellationToken).ConfigureAwait(false);

        return value.ValueKind == JsonValueKind.True;
    }

    public async Task DetachInstallMediaAsync(string name, CancellationToken cancellationToken) =>
        await RunAsync(
            "detach-media",
            name,
            HyperVScript.DetachInstallMedia(name),
            ShortTimeout,
            progress: null,
            cancellationToken).ConfigureAwait(false);

    /// <summary>The VHDX path for a VM, or null when neither host storage config nor startup option sets a root.</summary>
    private async Task<string?> VhdPathForAsync(string vmName, CancellationToken cancellationToken)
    {
        var configured = _config is null ? null : (await _config.GetAsync<StorageConfig>("storage", cancellationToken).ConfigureAwait(false))?.VmStorageRoot;
        var root = StoragePathRules.ResolveConfiguredRoot(configured, _options);
        if (string.IsNullOrWhiteSpace(root))
        {
            return null;
        }

        var validated = ArgumentGuard.WindowsPath(root, "Constructd:VmStorageRoot")
            .TrimEnd('\\', '/');

        return $@"{validated}\{ArgumentGuard.VmName(vmName)}.vhdx";
    }

    /// <summary>
    /// Runs one driver script and returns its <c>value</c>. Progress lines are forwarded as they
    /// arrive, minus the final JSON line, which is the result rather than progress.
    /// </summary>
    private async Task<JsonElement> RunAsync(
        string operation,
        string vmName,
        string script,
        TimeSpan timeout,
        IProgress<string>? progress,
        CancellationToken cancellationToken)
    {
        var arguments = new[]
        {
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-EncodedCommand",
            PowerShellEncoding.Encode(script),
        };

        var lines = progress is null ? null : new WithheldLastLineProgress(progress);

        var result = await _processes.RunAsync(
            _options.PowerShellPath,
            arguments,
            standardInput: null,
            timeout,
            lines,
            cancellationToken).ConfigureAwait(false);

        if (result.TimedOut)
        {
            ReportScriptErrors(progress, operation, vmName, result.StandardError);
            throw Fail(operation, vmName, $"timed out after {timeout.TotalMinutes:0} minutes");
        }

        if (result.ExitCode != 0)
        {
            // The script's own error text goes to the job's PROGRESS, like the Proxmox driver's
            // qm output, and to the service's own log: the job's owner and the operator see why
            // (a VHDX that exists, a missing switch) without it ever reaching the persisted error,
            // the audit trail or the API.
            ReportScriptErrors(progress, operation, vmName, result.StandardError);
            throw Fail(operation, vmName, $"powershell.exe exited with {result.ExitCode}");
        }

        var lastLine = LastNonEmptyLine(result.StandardOutput);
        if (lastLine is null)
        {
            throw Fail(operation, vmName, "the script produced no output");
        }

        JsonDocument document;
        try
        {
            document = JsonDocument.Parse(lastLine);
        }
        catch (JsonException)
        {
            throw Fail(operation, vmName, "the last output line was not the expected JSON envelope");
        }

        using (document)
        {
            var root = document.RootElement;

            if (root.ValueKind != JsonValueKind.Object || !root.TryGetProperty("ok", out var ok))
            {
                throw Fail(operation, vmName, "the result envelope was not the expected shape");
            }

            if (ok.ValueKind != JsonValueKind.True)
            {
                if (root.TryGetProperty("error", out var error) && error.ValueKind == JsonValueKind.String &&
                    error.GetString() is { Length: > 0 } text)
                {
                    progress?.Report("driver: " + text);
                    _logger.LogWarning("Hyper-V driver operation {Operation} for {Vm}: driver: {Text}", operation, vmName.Length == 0 ? "-" : vmName, text);
                }

                var code = root.TryGetProperty("code", out var codeProp) && codeProp.ValueKind == JsonValueKind.String
                    ? codeProp.GetString()
                    : null;
                long? neededBytes = root.TryGetProperty("neededBytes", out var neededProp) && neededProp.TryGetInt64(out var n) && n > 0 ? n : null;
                long? freeBytes = root.TryGetProperty("freeBytes", out var freeProp) && freeProp.TryGetInt64(out var f) && f >= 0 ? f : null;
                if (string.IsNullOrWhiteSpace(code) && root.TryGetProperty("hresults", out var hrProp) && hrProp.ValueKind == JsonValueKind.Array)
                {
                    foreach (var item in hrProp.EnumerateArray())
                    {
                        if (item.TryGetInt32(out var hr) && IsOutOfMemoryHResult(hr))
                        {
                            code = "insufficient-host-memory";
                            break;
                        }
                    }
                }

                throw Fail(operation, vmName, "the driver reported the operation as failed",
                    string.IsNullOrWhiteSpace(code) ? null : code, neededBytes, freeBytes);
            }

            // Cloned: the document is disposed on the way out.
            return root.TryGetProperty("value", out var value) ? value.Clone() : default;
        }
    }

    /// <summary>
    /// Builds the exception and logs the failure.
    ///
    /// <paramref name="reason"/> is <em>composed here</em> and is deliberately never built from the
    /// child's stdout or stderr. PowerShell error text routinely carries a script path, a whole command
    /// line, or the values a cmdlet was called with — and this service's rule is that dependency text is
    /// not repeated verbatim anywhere, the log included (see <see cref="SafeError"/>). What an operator
    /// gets instead is the operation, the VM, and how it failed; what they get for detail is the
    /// driver's own progress output, which is streamed to the job as it happens.
    /// </summary>
    /// <summary>
    /// The first lines of a failed script's stderr, as progress and in the service log. Progress is
    /// the job owner's channel and the log is the operator's; neither is persisted as the error,
    /// audited or returned by the API, so the text can be PowerShell's own -- capped, because a
    /// stack of "At line:" frames says nothing more than the first one.
    /// </summary>
    private void ReportScriptErrors(IProgress<string>? progress, string operation, string vmName, string standardError)
    {
        if (string.IsNullOrWhiteSpace(standardError))
        {
            return;
        }

        var shown = 0;
        foreach (var line in standardError.Split('\n'))
        {
            var text = line.Trim();
            if (text.Length == 0)
            {
                continue;
            }

            progress?.Report("powershell: " + text);
            _logger.LogWarning("Hyper-V driver operation {Operation} for {Vm}: powershell: {Text}", operation, vmName.Length == 0 ? "-" : vmName, text);
            if (++shown == 6)
            {
                break;
            }
        }
    }

    // 0x800705AA (ERROR_NO_SYSTEM_RESOURCES), 0x8007000E (E_OUTOFMEMORY), 0x80070008 (ERROR_NOT_ENOUGH_MEMORY)
    private static bool IsOutOfMemoryHResult(int hr) =>
        hr is unchecked((int)0x800705AA) or unchecked((int)0x8007000E) or unchecked((int)0x80070008);

    private HypervisorOperationException Fail(string operation, string vmName, string reason,
        string? failureCode = null, long? neededBytes = null, long? freeBytes = null)
    {
        _logger.LogError(
            "Hyper-V driver operation {Operation} for {Vm} failed: {Reason}",
            operation,
            vmName.Length == 0 ? "-" : vmName,
            reason);

        return new HypervisorOperationException(operation, vmName, reason, failureCode, neededBytes, freeBytes);
    }

    private static bool ReadBool(JsonElement value, string property) =>
        value.ValueKind == JsonValueKind.Object &&
        value.TryGetProperty(property, out var flag) &&
        flag.ValueKind == JsonValueKind.True;

    private static string? LastNonEmptyLine(string output)
    {
        var lines = output.Split('\n');
        for (var i = lines.Length - 1; i >= 0; i--)
        {
            var line = lines[i].Trim();
            if (line.Length > 0)
            {
                return line;
            }
        }

        return null;
    }

}

/// <summary>
/// Forwards every line except the most recent one, so the caller never sees the result envelope: the
/// script prints its JSON as the last stdout line, and until another line arrives the pending line
/// might be exactly that. Progress lags by one line and stops one line short, which is what "the
/// driver's own <c>Write-Step</c>/<c>Write-Ok</c> output, and nothing else" costs.
/// </summary>
internal sealed class WithheldLastLineProgress(IProgress<string> inner) : IProgress<string>
{
    private readonly Lock _gate = new();
    private string? _pending;

    public void Report(string value)
    {
        if (string.IsNullOrWhiteSpace(value))
        {
            return;
        }

        string? release;
        lock (_gate)
        {
            release = _pending;
            _pending = value.TrimEnd();
        }

        if (release is not null)
        {
            inner.Report(release);
        }
    }
}
