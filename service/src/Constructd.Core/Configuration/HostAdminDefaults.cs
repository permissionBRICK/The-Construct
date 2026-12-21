using Constructd.Core.Domain;
namespace Constructd.Core.Configuration;

public static class HostAdminDefaults
{
    public static UsageConfig Usage { get; } = new();
    public static MemoryPressureConfig MemoryPressure { get; } = new();
    public static CapacityConfig Capacity { get; } = new(CapacityMode.Observe, null, 20L << 30, null, null, 60, 600);
    public static UserDefaultsConfig UserDefaults { get; } = new(1, true, 1, null, null, null, null, true, true);
    public static UserCapsConfig UserCaps { get; } = new(null, null, null, null, null, null, null);
    public static LifecycleConfig Lifecycle { get; } = new(300, 30, 600);
    public static MediaConfig Media { get; } = new(16L << 30, 20, 8 << 20, 24, 180, true, null);
    public static NetworkConfig Network { get; } = new(true, true);
    public static VirtualizationConfig Virtualization { get; } = new(true, true);
    public static UpdatesConfig Updates { get; } = new("permissionBRICK/The-Construct", "main", 60, 120);
    public static VaultConfig Vault { get; } = new();
    public static HttpsConfig Https { get; } = new();
    public static BackupsConfig Backups { get; } = new();
    public static RepairConfig Repair { get; } = new();
    public static StorageConfig Storage { get; } = new();
    public static IdleConfig Idle { get; } = new();

    /// <summary>Builds the default <see cref="IdleConfig"/> from startup <see cref="IdleOptions"/> when no host section is stored yet.</summary>
    public static IdleConfig IdleFrom(IdleOptions options) => new(
        options.DefaultTimeoutMinutes > 0 ? options.DefaultTimeoutMinutes : 120,
        options.DefaultAction,
        options.MaxTimeoutMinutes > 0 ? options.MaxTimeoutMinutes : null);
}

public sealed class HostAdminOptions
{
    public HostAdminCapacityOptions Capacity { get; set; } = new();
    public HostAdminUpdatesOptions Updates { get; set; } = new();
    public HostAdminMediaOptions Media { get; set; } = new();
    public HostAdminSourceOptions Source { get; set; } = new();
}
public sealed class HostAdminCapacityOptions { public CapacityMode Mode { get; set; } = CapacityMode.Observe; }
public sealed class HostAdminUpdatesOptions
{
    public string? Repository { get; set; }

    /// <summary>
    /// The update channel the installer set (the channel of the device that installed the engine for itself): the
    /// default until the host stores an <c>updates</c> section. Ignored when it names no channel.
    /// </summary>
    public string? Channel { get; set; }
}
public sealed class HostAdminMediaOptions { public string? RootDir { get; set; } }

public sealed class HostAdminSourceOptions
{
    public bool Enabled { get; set; } = true;
    public string? RootDir { get; set; }
    public long MaxItemBytes { get; set; } = 256L << 20;
    public long MaxTotalBytes { get; set; } = 2L << 30;
    public string? FakeReleaseDir { get; set; }
}
