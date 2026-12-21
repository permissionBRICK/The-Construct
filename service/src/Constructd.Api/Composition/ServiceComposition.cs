using Constructd.Core.Abstractions;
using Constructd.Core.Configuration;
using Constructd.Core.Logic;
using Constructd.Core.Services;
using Constructd.Fakes;
using Constructd.Sqlite;
using Constructd.Windows.Forwards;
using Constructd.Windows.HyperV;
using Constructd.Windows.Iso;
using Constructd.Windows.Network;
using Constructd.Windows.Power;
using Constructd.Windows.Process;

namespace Constructd.Api.Composition;

/// <summary>
/// The one place that decides which implementation of each Core interface is used. Two independent
/// axes:
///
/// <list type="bullet">
/// <item><b>Persistence</b> — SQLite (default) or in-memory. Cross-platform, so it is real here.</item>
/// <item><b>Platform</b> — the Hyper-V driver, the ISO builder and the port-forward manager. Those
/// are Windows-only and land in the follow-up batches; fake mode substitutes them.</item>
/// </list>
///
/// Adding the Windows implementations means writing them and extending
/// <see cref="AddPlatformImplementations"/> — no endpoint, policy or job code changes.
/// </summary>
public static class ServiceComposition
{
    public static IServiceCollection AddConstructdServices(
        this IServiceCollection services,
        ConstructdOptions options)
    {
        ArgumentNullException.ThrowIfNull(options);

        if (options.IsProxmox) options.Proxmox.ValidateConsolePorts(options.SshForwardPorts, options.AppForwardPorts);

        // Platform-agnostic and therefore checked in EVERY mode, fake included: a
        // PublicHostPattern that does not render to a host name would otherwise surface as a
        // URL nobody can open, weeks after it was configured (plan §4.12).
        if (PublicHostPatternRules.Validate(options.PublicHostPattern) is { } patternProblem)
        {
            throw new InvalidOperationException(patternProblem);
        }

        services.AddConstructdStores(options);
        services.AddHostAdminCore(options);
        services.AddVaultPlatform(options);

        if (options.Fake)
        {
            services.AddFakePlatform();
        }
        else
        {
            services.AddPlatformImplementations(options);
        }

        services.AddHttpsForwards();
        services.AddProvisioning(options);
        services.AddRepairAgent(options);

        // Platform-agnostic, so these are the real implementations in every mode: the job engine runs
        // jobs in this process and persists them through whichever IJobStore was registered, and the
        // idle engine only talks to the driver, the forward manager and the repository.
        services.AddSingleton<InProcessJobEngine>(sp =>
        {
            var logger = sp.GetRequiredService<ILoggerFactory>().CreateLogger<InProcessJobEngine>();

            return new InProcessJobEngine(
                sp.GetRequiredService<IClock>(),
                sp.GetRequiredService<IJobStore>(),
                // A safe description and the job's own identifiers — never the exception object, whose
                // rendered form would carry the dependency's message, stack trace and Data with it.
                (job, error) => logger.LogError(
                    "Job {JobId} ({Kind}) for {Vm} failed: {Error}.",
                    job.Id, job.Kind, job.VmName ?? "-", error), sp.GetRequiredService<IMaintenanceGate>(), sp.GetRequiredService<ChangeFeed>(),
                new HostConfigProgressPlans(sp.GetRequiredService<IHostConfigStore>()));
        });
        services.AddSingleton<IJobEngine>(sp => sp.GetRequiredService<InProcessJobEngine>());

        services.AddSingleton<MemoryPressureState>();
        services.AddSingleton(sp => new MemoryPressureServices(sp.GetRequiredService<IHostConfigStore>(),
            sp.GetRequiredService<ICapacityLedger>(), sp.GetRequiredService<IJobQueryStore>(),
            sp.GetRequiredService<IVmMetadataStore>(), sp.GetRequiredService<IClock>(),
            sp.GetRequiredService<MemoryPressureState>(), options.IsProxmox));
        services.AddSingleton<IIdlePolicyEngine>(sp => new IdlePolicyEngine(
            sp.GetRequiredService<IVmRepository>(),
            sp.GetRequiredService<IPortForwardManager>(),
            sp.GetRequiredService<IHypervisorDriver>(),
            sp.GetRequiredService<IAuditLog>(),
            options.Idle,
            sp.GetRequiredService<IVmOperationGate>(),
            sp.GetRequiredService<MemoryPressureServices>(),
            sp.GetRequiredService<IVaultUnlocks>(),
            sp.GetRequiredService<IIdlePolicyResolver>()));

        // Keeping the host awake is platform-agnostic policy over the VM registry (plan §4.13); only
        // the guard under it is a platform call, and off Windows that guard does nothing.
        services.AddSingleton(sp => new HostPowerCoordinator(
            sp.GetRequiredService<IVmRepository>(),
            sp.GetRequiredService<IHostPowerGuard>(),
            options.Power));

        return services;
    }

    /// <summary>
    /// The persistence axis on its own: the clock and every store, with no platform implementation and
    /// no HTTP host. That is all the admin CLI (<c>constructd admin …</c>) needs, and it must work on a
    /// host where the hypervisor is unreachable — adding a user should not depend on Hyper-V.
    /// </summary>
    public static IServiceCollection AddConstructdStores(
        this IServiceCollection services,
        ConstructdOptions options)
    {
        ArgumentNullException.ThrowIfNull(options);

        services.AddSingleton<IClock, SystemClock>();
        services.AddSingleton<ChangeFeed>();

        if (options.EffectivePersistence == PersistenceMode.Sqlite)
        {
            services.AddSqliteStores(options);
        }
        else
        {
            services.AddInMemoryStores();
        }

        return services;
    }

    /// <summary>The durable store: one SQLite file, hand-written SQL, schema created at startup.</summary>
    private static void AddSqliteStores(this IServiceCollection services, ConstructdOptions options)
    {
        services.AddSingleton(_ =>
        {
            var database = new SqliteDatabase(options.DatabasePath);
            database.EnsureCreated();
            return database;
        });

        services.AddSingleton<IUserStore, SqliteUserStore>();
        services.AddSingleton<SqliteVmRepository>();
        services.AddSingleton<IVmRepository>(sp => new ChangeReportingVmRepository(sp.GetRequiredService<SqliteVmRepository>(), sp.GetRequiredService<ChangeFeed>()));
        services.AddSingleton<ITokenUsageStore, SqliteTokenUsageStore>();
        services.AddSingleton<IAuditLog, SqliteAuditLog>();
        services.AddSingleton<IJobStore, SqliteJobStore>();
        services.AddSingleton<IForwardStore, SqliteForwardStore>();
        services.AddSingleton<ITokenService>(sp => new SqliteTokenService(
            sp.GetRequiredService<SqliteDatabase>(),
            sp.GetRequiredService<IClock>(),
            sp.GetRequiredService<IUserStore>(),
            sp.GetRequiredService<IVmRepository>()));
    }

    /// <summary>State for the lifetime of the process only — development and tests.</summary>
    private static void AddInMemoryStores(this IServiceCollection services)
    {
        services.AddSingleton<InMemoryUserStore>();
        services.AddSingleton<IUserStore>(sp => sp.GetRequiredService<InMemoryUserStore>());

        services.AddSingleton<InMemoryVmRepository>();
        services.AddSingleton<IVmRepository>(sp => new ChangeReportingVmRepository(sp.GetRequiredService<InMemoryVmRepository>(), sp.GetRequiredService<ChangeFeed>()));
        services.AddSingleton<ITokenUsageStore>(sp => sp.GetRequiredService<InMemoryVmRepository>());

        services.AddSingleton<InMemoryAuditLog>();
        services.AddSingleton<IAuditLog>(sp => sp.GetRequiredService<InMemoryAuditLog>());

        services.AddSingleton<InMemoryJobStore>();
        services.AddSingleton<IJobStore>(sp => sp.GetRequiredService<InMemoryJobStore>());

        services.AddSingleton<InMemoryForwardStore>();
        services.AddSingleton<IForwardStore>(sp => sp.GetRequiredService<InMemoryForwardStore>());

        services.AddSingleton<InMemoryTokenService>();
        services.AddSingleton<ITokenService>(sp => sp.GetRequiredService<InMemoryTokenService>());
    }

    /// <summary>Hypervisor, ISO build and port forwards without Windows — fake mode only.</summary>
    private static void AddFakePlatform(this IServiceCollection services)
    {
        services.AddSingleton<FakeHypervisorDriver>();
        services.AddSingleton<IHypervisorDriver>(sp => sp.GetRequiredService<FakeHypervisorDriver>());
        services.AddSingleton<IVmCpuDriver>(sp => sp.GetRequiredService<FakeHypervisorDriver>());
        services.AddSingleton<IVmMemoryDriver>(sp => sp.GetRequiredService<FakeHypervisorDriver>());
        services.AddSingleton<IVmMemoryFloorDriver>(sp => sp.GetRequiredService<FakeHypervisorDriver>());
        services.AddSingleton<IVmFactsDriver>(sp => sp.GetRequiredService<FakeHypervisorDriver>());
        services.AddSingleton<IVmStorageDriver>(sp => sp.GetRequiredService<FakeHypervisorDriver>());
        services.AddSingleton<InMemoryLanAccess>();
        services.AddSingleton<ILanAccess>(sp => sp.GetRequiredService<InMemoryLanAccess>());

        services.AddSingleton<FakeIsoBuilder>();
        services.AddSingleton<IIsoBuilder>(sp => sp.GetRequiredService<FakeIsoBuilder>());
        // Read-only catalog status is available in fake mode too; building remains faked.
        services.AddSingleton<IIsoFileSystem, IsoFileSystem>();
        services.AddSingleton<IIsoCatalog>(sp => new FileIsoCatalog(
            sp.GetRequiredService<IIsoFileSystem>(), sp.GetRequiredService<IClock>(),
            sp.GetRequiredService<ConstructdOptions>().Iso.CacheDir,
            sp.GetRequiredService<ILoggerFactory>().CreateLogger<FileIsoCatalog>()));

        services.AddSingleton(sp =>
        {
            var options = sp.GetRequiredService<ConstructdOptions>();
            return new InMemoryPortForwardManager(
                sp.GetRequiredService<IClock>(),
                sp.GetRequiredService<IVmRepository>(),
                sp.GetRequiredService<IForwardStore>(),
                options.SshForwardPorts,
                options.AppForwardPorts);
        });
        services.AddSingleton<IPortForwardManager>(sp => sp.GetRequiredService<InMemoryPortForwardManager>());

        // Nothing to keep awake: fake mode manages no real machine.
        services.AddSingleton<IHostPowerGuard, NullHostPowerGuard>();
    }

    /// <summary>
    /// The Windows host implementations:
    /// <list type="bullet">
    /// <item><c>IHypervisorDriver</c> → <c>powershell.exe</c> running the repo's own
    /// <c>drivers/Load-ConstructDriver.ps1</c> contract,</item>
    /// <item><c>IIsoBuilder</c> → the ISO catalog, with native media production by default,</item>
    /// <item><c>IPortForwardManager</c> → <c>netsh interface portproxy</c> plus TCP-table connection
    /// counting for the idle signal.</item>
    /// </list>
    ///
    /// All three go through <see cref="IProcessRunner"/>, so nothing here builds a command string.
    /// Off Windows the service refuses to start rather than pretending to work; persistence is
    /// unaffected either way, because the SQLite stores above are real in every mode.
    /// </summary>
    public static IServiceCollection AddPlatformImplementations(
        this IServiceCollection services,
        ConstructdOptions options)
    {
        ArgumentNullException.ThrowIfNull(options);

        // The Proxmox platform runs on the node itself (Linux) — see ProxmoxComposition.
        if (options.IsProxmox)
        {
            return services.AddProxmoxPlatform(options);
        }

        // Existing VMs reachable over SSH; any OS (ExternalComposition).
        if (options.IsExternal)
        {
            return services.AddExternalPlatform(options);
        }

        if (!OperatingSystem.IsWindows())
        {
            throw new InvalidOperationException(
                "constructd has no hypervisor platform here: the Hyper-V driver, the ISO catalog and " +
                "the portproxy forward manager need Windows, and this process is running on " +
                $"{Environment.OSVersion.Platform}. Start the service with --fake (or " +
                "Constructd:Fake=true); persistence works in both modes. On a Proxmox VE node, set " +
                "Constructd:Backend=proxmox (service/host/install-construct-host.sh does); for VMs that " +
                "already exist and answer SSH, set Constructd:Backend=external.");
        }

        return services.AddHyperVPlatform(options);
    }

    /// <summary>
    /// The Hyper-V platform's registrations, without the operating-system check in front of them, so a
    /// test can compose them off Windows. Needs no Construct checkout: the driver's PowerShell ships in
    /// the service package (<see cref="HyperVScripts"/>).
    /// </summary>
    [System.Diagnostics.CodeAnalysis.SuppressMessage("Interoperability", "CA1416:Validate platform compatibility",
        Justification = "Only registers the Windows services; the caller checks the OS, and a test composes them off Windows without resolving them.")]
    public static IServiceCollection AddHyperVPlatform(this IServiceCollection services, ConstructdOptions options)
    {
        ValidatePlatformOptions(options);

        services.AddSingleton<IProcessRunner, ProcessRunner>();
        services.AddSingleton<IIsoFileSystem, IsoFileSystem>();
        services.AddSingleton<IHostAddressResolver, DnsHostAddressResolver>();
        services.AddSingleton<ITcpTableReader, IpHlpApiTcpTableReader>();

        services.AddSingleton<IIsoDownloader, HttpIsoDownloader>();

        services.AddSingleton<IHypervisorDriver, HyperVDriver>();
        services.AddSingleton<IVmCpuDriver>(sp => (HyperVDriver)sp.GetRequiredService<IHypervisorDriver>());
        services.AddSingleton<IVmMemoryDriver>(sp => (HyperVDriver)sp.GetRequiredService<IHypervisorDriver>());
        services.AddSingleton<IVmFactsDriver>(sp => (HyperVDriver)sp.GetRequiredService<IHypervisorDriver>());
        services.AddSingleton<IVmStorageDriver>(sp => (HyperVDriver)sp.GetRequiredService<IHypervisorDriver>());
        services.AddSingleton<IPortForwardManager, NetshPortForwardManager>();
        services.AddSingleton<ILanAccess, FirewallLanAccess>();
        if (options.Solo) services.AddHostedService<Hosting.GuestFirewall>();

        // Held while VMs run so the host does not sleep under them; the container disposes it at
        // shutdown, which clears the request.
        services.AddSingleton<IHostPowerGuard, WindowsHostPowerGuard>();

        services.AddIsoStrategy(options);

        return services;
    }

    /// <summary>
    /// THE place that maps <c>Constructd:Iso:Mode</c> to an ISO build strategy. Adding a
    /// strategy is a new <see cref="IIsoBuilder"/> (and, if it can produce media, an
    /// <see cref="IIsoMediaBuilder"/>) plus one case here — no endpoint, job or CLI code changes,
    /// because everything else talks to the two seams and the catalog.
    ///
    /// Three registrations, and they are deliberately independent:
    /// <list type="bullet">
    /// <item>the <b>catalog</b> — versioned files, pointer, sidecars — shared by every strategy;</item>
    /// <item>the <b>producing</b> side (<see cref="IIsoMediaBuilder"/>), which is what
    /// <c>admin iso build</c> drives as the interactive administrator. It is registered whatever the
    /// mode is: in <c>Prebuilt</c> mode building the media is the whole point, and in <c>PerVm</c>
    /// mode an admin can still publish a catalog entry;</item>
    /// <item>the <b>consuming</b> side (<see cref="IIsoBuilder"/>), chosen by the mode. This is the
    /// only line that differs between a host that consumes pre-built media and one whose service
    /// identity can run WSL per VM.</item>
    /// </list>
    /// </summary>
    public static IServiceCollection AddIsoStrategy(
        this IServiceCollection services,
        ConstructdOptions options)
    {
        ArgumentNullException.ThrowIfNull(options);

        services.AddSingleton<IIsoCatalog>(sp => new FileIsoCatalog(
            sp.GetRequiredService<IIsoFileSystem>(),
            sp.GetRequiredService<IClock>(),
            options.Iso.CacheDir,
            sp.GetRequiredService<ILoggerFactory>().CreateLogger<FileIsoCatalog>()));

        // Native media is the Windows default; the shell strategy remains explicit legacy PerVm.
        services.AddSingleton<WslIsoBuilder>();
        services.AddSingleton<NativeIsoBuilder>();
        services.AddSingleton<IIsoMediaBuilder>(sp => options.Iso.Mode == IsoBuildMode.PerVm
            ? sp.GetRequiredService<WslIsoBuilder>() : sp.GetRequiredService<NativeIsoBuilder>());

        switch (options.Iso.Mode)
        {
            case IsoBuildMode.Prebuilt:
            case IsoBuildMode.Native:
                services.AddSingleton<IIsoBuilder>(sp => new OnDemandIsoBuilder(
                    sp.GetRequiredService<IIsoCatalog>(),
                    sp.GetRequiredService<IIsoMediaBuilder>(),
                    sp.GetRequiredService<IIsoFileSystem>(),
                    sp.GetRequiredService<IClock>(),
                    options));
                break;

            case IsoBuildMode.PerVm:
                services.AddSingleton<IIsoBuilder>(sp => sp.GetRequiredService<WslIsoBuilder>());
                break;

            default:
                // Unreachable: ValidatePlatformOptions refuses these at startup. Kept so that adding a
                // value to the enum without adding it here fails loudly rather than silently falling
                // back to a strategy nobody asked for.
                throw new InvalidOperationException(UnimplementedModeMessage(options.Iso.Mode));
        }

        return services;
    }

    /// <summary>Why a planned mode is not a working mode, and what to set instead.</summary>
    private static string UnimplementedModeMessage(IsoBuildMode mode) =>
        $"Constructd:Iso:Mode is '{mode}', which is a planned ISO build strategy (service/README.md, " +
        "\"ISO build strategies\") and is not implemented yet. Use 'Prebuilt' " +
        "(an administrator builds the media with 'constructd admin iso build') or 'PerVm' (the " +
        "service builds one ISO per VM through WSL, which needs a service identity that can run it).";

    /// <summary>
    /// Fails at startup on a misconfiguration that would otherwise surface as a failed VM creation
    /// twenty minutes in: an unimplemented ISO mode, or a service package without the driver's scripts.
    /// </summary>
    private static void ValidatePlatformOptions(ConstructdOptions options)
    {
        if (options.Iso.Mode is not (IsoBuildMode.Prebuilt or IsoBuildMode.PerVm or IsoBuildMode.Native))
        {
            throw new InvalidOperationException(UnimplementedModeMessage(options.Iso.Mode));
        }

        foreach (var script in HyperVScripts.All)
        {
            if (!File.Exists(HyperVScripts.PathOf(script)))
            {
                throw new InvalidOperationException(
                    $"The service package is incomplete: the Hyper-V driver script {HyperVScripts.PathOf(script)} is missing. Reinstall the host package.");
            }
        }
    }
}
