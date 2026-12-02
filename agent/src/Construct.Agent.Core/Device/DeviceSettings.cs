using System.Text.Json;

namespace Construct.Agent.Device;

/// <summary>The device's own choices.</summary>
public sealed record DeviceSettingsValue
{
    /// <summary>The device's release channel (12A.3): <c>stable</c>, <c>nightly</c> or a manifest URL.</summary>
    public string Channel { get; init; } = "stable";

    /// <summary>Installs a release by itself when idle (12.1, off by default).</summary>
    public bool AutoUpdate { get; init; }

    /// <summary>Desktop notifications from the VMs (<c>construct notify</c>); on by default. Off: they are read and dropped.</summary>
    public bool Notifications { get; init; } = true;

    /// <summary>The VMs (<c>engine/vm</c>) whose microphone passthrough is on.</summary>
    public IReadOnlyList<string> Mic { get; init; } = [];

    /// <summary>
    /// The capture device the microphone passthrough records from (<c>construct.micDevice</c>): an id from the device's
    /// microphone list, or null for the system's default recording device.
    /// </summary>
    public string? MicDevice { get; init; }

    /// <summary>The notices put away on this device (a failed job's, by the UI's key), so every surface hides them; the newest 200.</summary>
    public IReadOnlyList<string> Dismissed { get; init; } = [];
}

/// <summary>The device's own settings in <c>device.json</c> next to the state (0600).</summary>
public sealed class DeviceSettings(string path)
{
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web) { WriteIndented = true };
    private readonly object _gate = new();

    public DeviceSettingsValue Read()
    {
        lock (_gate)
        {
            try { return File.Exists(path) ? JsonSerializer.Deserialize<DeviceSettingsValue>(File.ReadAllBytes(path), Json) ?? new() : new(); }
            catch (JsonException) { return new(); }
        }
    }

    public DeviceSettingsValue Update(Func<DeviceSettingsValue, DeviceSettingsValue> change)
    {
        lock (_gate)
        {
            var next = change(Read());
            PrivateFiles.Write(path, JsonSerializer.SerializeToUtf8Bytes(next, Json));
            return next;
        }
    }
}
